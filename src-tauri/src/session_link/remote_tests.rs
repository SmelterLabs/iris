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
    let san_dns = der_tlv(0x82, b"localhost");
    let san_ip = der_tlv(0x87, &[127, 0, 0, 1]);
    let leaf_san = der_seq(&[&oid_san, &der_octet_string(&der_seq(&[&san_dns, &san_ip]))]);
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
}

struct MockRemoteGateway {
    base_url: String,
    tls: TestTlsIdentity,
    state: Arc<Mutex<MockRemoteState>>,
    hangup_tx: tokio::sync::broadcast::Sender<()>,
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
        let _ = &tls.cert_der;
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let base_url = format!("https://127.0.0.1:{}", addr.port());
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
        }));
        let (hangup_tx, _) = tokio::sync::broadcast::channel::<()>(16);
        let acceptor = tls.acceptor.clone();
        let shared = Arc::clone(&state);
        let hup = hangup_tx.clone();

        let task = tokio::spawn(async move {
            loop {
                let Ok((tcp, _)) = listener.accept().await else {
                    return;
                };
                let acceptor = acceptor.clone();
                let shared = Arc::clone(&shared);
                let mut hup_rx = hup.subscribe();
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
                        let auth_ok = {
                            let mut st = shared.lock().unwrap();
                            st.ws_targets.push(target.clone());
                            st.ws_protocols.push(offered_raw.clone());
                            let offered: Vec<&str> =
                                offered_raw.split(',').map(str::trim).collect();
                            let has_proto = offered.iter().any(|p| *p == PROTOCOL);
                            let ticket = offered
                                .iter()
                                .find_map(|p| p.strip_prefix("hermes-gateway-ticket."));
                            match (has_proto, ticket) {
                                (true, Some(tkt)) if st.unused_tickets.remove(tkt) => {
                                    st.redeemed_tickets.push(tkt.to_string());
                                    st.ws_connections += 1;
                                    true
                                }
                                _ => false,
                            }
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
                            |_req: &Request, mut resp: Response| {
                                resp.headers_mut().insert(
                                    "Sec-WebSocket-Protocol",
                                    PROTOCOL.parse().expect("header"),
                                );
                                Ok(resp)
                            },
                        );
                        let Ok(mut ws) = accept.await else {
                            return;
                        };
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
                                    shared.lock().unwrap().rpc_calls.push((rpc_method.to_string(), params.clone()));
                                    let result = match rpc_method {
                                        "runtime.describe" => json!({
                                            "capabilities": ["durable-admission-v1", "event-replay-v1", "client-identity-v1"],
                                            "session_create": { "sources": ["cli", "tui"], "parameters": ["cwd", "title", "client", "model", "provider", "reasoning"] },
                                        }),
                                        "session.list" => {
                                            let profile = params.get("profile").and_then(Value::as_str).unwrap_or("default");
                                            json!({
                                                "profile": profile,
                                                "sessions": [{ "session_id": format!("sess-{profile}"), "running": false }],
                                            })
                                        }
                                        "session.create" => {
                                            let profile = params.get("profile").and_then(Value::as_str).unwrap_or("default");
                                            json!({
                                                "session_id": format!("remote-{profile}-1"),
                                                "stored_session_id": format!("remote-{profile}-1"),
                                                "running": false,
                                                "last_sequence": 0,
                                                "replay_epoch": "remote-epoch-1",
                                                "revision": 1,
                                                "execution_generation": 1,
                                                "pending": [],
                                                "prompts": [],
                                            })
                                        }
                                        _ => json!({ "ok": true }),
                                    };
                                    let answer = json!({ "jsonrpc": "2.0", "id": id, "result": result });
                                    if ws.send(Message::text(answer.to_string())).await.is_err() {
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
                    let response = {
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
                                ),
                                TicketFault::Status(code) => {
                                    let body = json!({ "detail": format!("forced {code}") }).to_string();
                                    format!(
                                        "HTTP/1.1 {code} Error\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                        body.len()
                                    )
                                }
                                TicketFault::None => {
                                    if !token_ok {
                                        let body = r#"{"detail":"invalid session token"}"#;
                                        format!(
                                            "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                            body.len()
                                        )
                                    } else {
                                        st.ticket_seq += 1;
                                        let tkt = format!("remote-tkt-{}", st.ticket_seq);
                                        st.unused_tickets.insert(tkt.clone());
                                        let body = json!({ "ticket": tkt, "expires_in": 30 }).to_string();
                                        format!(
                                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                            body.len()
                                        )
                                    }
                                }
                            }
                        } else {
                            match st.rest_fault.clone() {
                                RestFault::Redirect(code, loc) => format!(
                                    "HTTP/1.1 {code} Redirect\r\nLocation: {loc}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                                ),
                                RestFault::Status(code) => {
                                    let body = json!({ "detail": format!("forced {code}") }).to_string();
                                    format!(
                                        "HTTP/1.1 {code} Error\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                        body.len()
                                    )
                                }
                                RestFault::None => {
                                    if !token_ok {
                                        let body = r#"{"detail":"invalid session token"}"#;
                                        format!(
                                            "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                            body.len()
                                        )
                                    } else if target.starts_with("/api/status") {
                                        let body = json!({
                                            "gateway_running": true,
                                            "overall": "ok",
                                            "version": "0.14.0-remote",
                                        })
                                        .to_string();
                                        format!(
                                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                            body.len()
                                        )
                                    } else if target.starts_with("/api/sessions") {
                                        let body = json!({
                                            "sessions": [{
                                                "id": "remote-s1",
                                                "title": "Remote Session",
                                                "target": target,
                                            }],
                                            "total": 1,
                                        })
                                        .to_string();
                                        format!(
                                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                            body.len()
                                        )
                                    } else {
                                        let body = r#"{"detail":"not found"}"#;
                                        format!(
                                            "HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                            body.len()
                                        )
                                    }
                                }
                            }
                        }
                    };
                    let _ = stream.write_all(response.as_bytes()).await;
                    let _ = stream.shutdown().await;
                });
            }
        });

        Self {
            base_url,
            tls,
            state,
            hangup_tx,
            task,
        }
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
    for bad in [
        "",
        "ws://gateway.example:9120",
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

    // WS target validator refuses ws:// and query strings (session token must never be in WS URL).
    assert!(remote_wss_connect_target("ws://gateway.example:9120/api/ws").is_err());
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
