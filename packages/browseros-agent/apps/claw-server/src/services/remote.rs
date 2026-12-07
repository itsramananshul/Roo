//! Authenticated remote gateway for phone access.
//!
//! Disabled by default. When enabled it binds the LAN interface and exposes
//! only the assistant API to devices that completed pairing. Raw OpenCode,
//! MCP and CDP ports are never exposed.
//!
//! Pairing: the desktop asks for a short-lived, single-use code, the phone
//! posts that code plus a device name, and receives a bearer token. Only the
//! SHA-256 hash of each token is stored.

use crate::error::{AppError, AppResult};
use axum::{
    body::Body,
    extract::{Request, State},
    http::{HeaderMap, StatusCode, header},
    response::{Html, IntoResponse, Response},
    routing::{get, post},
    Router,
};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    net::{IpAddr, UdpSocket},
    path::PathBuf,
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::sync::Mutex;
use tracing::{info, warn};

const PAIRING_TTL_MS: u64 = 5 * 60 * 1000;
const DEFAULT_REMOTE_PORT: u16 = 9410;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteDevice {
    pub id: String,
    pub name: String,
    pub token_hash: String,
    pub created: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteStatus {
    pub enabled: bool,
    pub port: u16,
    pub urls: Vec<String>,
    pub pairing_code: Option<String>,
    pub pairing_expires_at: Option<u64>,
    pub devices: Vec<RemoteDevice>,
}

struct Inner {
    enabled: bool,
    port: u16,
    code: Option<(String, u64)>,
    devices: Vec<RemoteDevice>,
}

#[derive(Clone)]
pub struct RemoteGateway {
    inner: Arc<Mutex<Inner>>,
    path: PathBuf,
    local_port: u16,
    http: reqwest::Client,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or_default()
}

fn hash(token: &str) -> String {
    let digest = Sha256::digest(token.as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

fn random_token() -> String {
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn random_code() -> String {
    format!("{:06}", rand::random::<u32>() % 1_000_000)
}

/// The machine's primary non-loopback IPv4 address, for the pairing URL.
fn lan_address() -> Option<IpAddr> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("8.8.8.8:80").ok()?;
    let addr = socket.local_addr().ok()?;
    let ip = addr.ip();
    (!ip.is_loopback() && !ip.is_unspecified()).then_some(ip)
}

#[derive(Serialize, Deserialize)]
struct Persisted {
    enabled: bool,
    #[serde(default)]
    devices: Vec<RemoteDevice>,
}

impl RemoteGateway {
    pub fn load(dir: &std::path::Path, enabled: bool, port: Option<u16>) -> Self {
        let path = dir.join("remote.json");
        let saved = std::fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Persisted>(&bytes).ok());
        let port = port
            .or_else(|| saved.as_ref().and_then(|_| None))
            .unwrap_or(DEFAULT_REMOTE_PORT);
        Self {
            inner: Arc::new(Mutex::new(Inner {
                enabled,
                port,
                code: None,
                devices: saved.map(|s| s.devices).unwrap_or_default(),
            })),
            path,
            local_port: 0,
            http: reqwest::Client::builder()
                .connect_timeout(std::time::Duration::from_secs(5))
                .read_timeout(std::time::Duration::from_secs(600))
                .build()
                .expect("remote gateway http client"),
        }
    }

    pub fn with_local_port(mut self, port: u16) -> Self {
        self.local_port = port;
        self
    }

    pub async fn status(&self) -> RemoteStatus {
        let inner = self.inner.lock().await;
        let urls = lan_address()
            .map(|ip| vec![format!("http://{ip}:{}", inner.port)])
            .unwrap_or_default();
        RemoteStatus {
            enabled: inner.enabled,
            port: inner.port,
            urls,
            pairing_code: inner.code.as_ref().map(|(code, _)| code.clone()),
            pairing_expires_at: inner.code.as_ref().map(|(_, exp)| *exp),
            devices: inner
                .devices
                .iter()
                .map(|device| RemoteDevice {
                    id: device.id.clone(),
                    name: device.name.clone(),
                    token_hash: String::new(),
                    created: device.created,
                })
                .collect(),
        }
    }

    pub async fn is_enabled(&self) -> bool {
        self.inner.lock().await.enabled
    }

    pub async fn port(&self) -> u16 {
        self.inner.lock().await.port
    }

    pub async fn generate_pairing_code(&self) -> (String, u64) {
        let code = random_code();
        let expires = now_ms() + PAIRING_TTL_MS;
        self.inner.lock().await.code = Some((code.clone(), expires));
        (code, expires)
    }

    async fn pair(&self, code: &str, name: &str) -> Option<String> {
        let mut inner = self.inner.lock().await;
        let Some((expected, expires)) = inner.code.clone() else {
            return None;
        };
        if now_ms() > expires || code.trim() != expected {
            return None;
        }
        inner.code = None;
        let token = random_token();
        let device = RemoteDevice {
            id: format!("dev_{}", ulid::Ulid::new()),
            name: if name.trim().is_empty() {
                "Phone".to_string()
            } else {
                name.trim().to_string()
            },
            token_hash: hash(&token),
            created: now_ms(),
        };
        inner.devices.push(device);
        let _ = self.persist(&inner).await;
        Some(token)
    }

    async fn authorize(&self, headers: &HeaderMap) -> bool {
        let Some(value) = headers.get(header::AUTHORIZATION) else {
            return false;
        };
        let Ok(value) = value.to_str() else {
            return false;
        };
        let Some(token) = value.strip_prefix("Bearer ") else {
            return false;
        };
        let hashed = hash(token.trim());
        self.inner
            .lock()
            .await
            .devices
            .iter()
            .any(|device| device.token_hash == hashed)
    }

    pub async fn revoke(&self, id: &str) -> bool {
        let mut inner = self.inner.lock().await;
        let before = inner.devices.len();
        inner.devices.retain(|device| device.id != id);
        let changed = inner.devices.len() != before;
        if changed {
            let _ = self.persist(&inner).await;
        }
        changed
    }

    async fn persist(&self, inner: &Inner) -> AppResult<()> {
        let saved = Persisted {
            enabled: inner.enabled,
            devices: inner.devices.clone(),
        };
        let bytes = serde_json::to_vec_pretty(&saved)?;
        if let Some(parent) = self.path.parent() {
            tokio::fs::create_dir_all(parent).await.map_err(|e| {
                AppError::Internal(format!("create remote config dir: {e}"))
            })?;
        }
        let tmp = self.path.with_extension("tmp");
        tokio::fs::write(&tmp, bytes)
            .await
            .map_err(|e| AppError::Internal(format!("write remote config: {e}")))?;
        tokio::fs::rename(&tmp, &self.path)
            .await
            .map_err(|e| AppError::Internal(format!("replace remote config: {e}")))?;
        Ok(())
    }

    /// Starts the LAN listener. No-op unless remote access is enabled.
    pub async fn serve(self: Arc<Self>) {
        if !self.is_enabled().await {
            return;
        }
        let port = self.port().await;
        let app = Router::new()
            .route("/", get(index))
            .route("/manifest.webmanifest", get(manifest))
            .route("/sw.js", get(sw))
            .route("/pair", post(pair))
            .fallback(proxy)
            .with_state(self.clone());
        let listener = match tokio::net::TcpListener::bind(("0.0.0.0", port)).await {
            Ok(listener) => listener,
            Err(err) => {
                warn!(error = %err, port, "remote gateway could not bind");
                return;
            }
        };
        info!(port, "remote gateway listening (pairing required)");
        if let Err(err) = axum::serve(listener, app).await {
            warn!(error = %err, "remote gateway stopped");
        }
    }
}

async fn pair(
    State(gateway): State<Arc<RemoteGateway>>,
    axum::Json(body): axum::Json<PairBody>,
) -> Response {
    match gateway.pair(&body.code, &body.name).await {
        Some(token) => axum::Json(serde_json::json!({
            "token": token,
            "device": body.name,
        }))
        .into_response(),
        None => (
            StatusCode::UNAUTHORIZED,
            axum::Json(serde_json::json!({
                "error": "invalid or expired pairing code"
            })),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
struct PairBody {
    code: String,
    #[serde(default)]
    name: String,
}

async fn index() -> Html<&'static str> {
    Html(include_str!("remote_app.html"))
}

async fn manifest() -> Response {
    (
        [(header::CONTENT_TYPE, "application/manifest+json")],
        r##"{"name":"BrowserOS Remote","short_name":"BrowserOS","start_url":"/","display":"standalone","background_color":"#f7f8fb","theme_color":"#0254ec"}"##,
    )
        .into_response()
}

async fn sw() -> Response {
    (
        [(header::CONTENT_TYPE, "application/javascript")],
        "self.addEventListener('install',()=>self.skipWaiting());self.addEventListener('activate',(e)=>e.waitUntil(self.clients.claim()));",
    )
        .into_response()
}

/// Authenticated, narrowly-scoped proxy to the local assistant API.
async fn proxy(
    State(gateway): State<Arc<RemoteGateway>>,
    req: Request,
) -> Response {
    let path = req.uri().path().to_string();
    if !allowed_path(&path) {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    }
    if !gateway.authorize(req.headers()).await {
        return (StatusCode::UNAUTHORIZED, "pair this device first").into_response();
    }
    let method = req.method().clone();
    let query = req
        .uri()
        .query()
        .map(|q| format!("?{q}"))
        .unwrap_or_default();
    let url = format!(
        "http://127.0.0.1:{}{}{}",
        gateway.local_port, path, query
    );
    let content_type = req
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let accept = req
        .headers()
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let body = axum::body::to_bytes(req.into_body(), 8 * 1024 * 1024)
        .await
        .unwrap_or_default();

    let mut upstream = gateway.http.request(
        reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap_or(reqwest::Method::GET),
        &url,
    );
    if let Some(content_type) = content_type {
        upstream = upstream.header("content-type", content_type);
    }
    upstream = upstream.header("accept", accept.unwrap_or_else(|| "*/*".to_string()));
    if !body.is_empty() {
        upstream = upstream.body(body.to_vec());
    }
    match upstream.send().await {
        Ok(response) => {
            let status = StatusCode::from_u16(response.status().as_u16())
                .unwrap_or(StatusCode::BAD_GATEWAY);
            let mut builder = Response::builder().status(status);
            for name in [header::CONTENT_TYPE, header::CACHE_CONTROL] {
                if let Some(value) = response.headers().get(&name) {
                    builder = builder.header(name, value);
                }
            }
            builder = builder.header("x-content-type-options", "nosniff");
            let stream = futures_util::stream::unfold(response, |mut response| async move {
                match response.chunk().await {
                    Ok(Some(bytes)) => Some((
                        Ok::<_, std::io::Error>(bytes),
                        response,
                    )),
                    _ => None,
                }
            });
            builder
                .body(Body::from_stream(stream))
                .unwrap_or_else(|_| {
                    (StatusCode::BAD_GATEWAY, "proxy error").into_response()
                })
        }
        Err(err) => {
            warn!(error = %err, "remote gateway upstream failed");
            (StatusCode::BAD_GATEWAY, "local assistant unavailable").into_response()
        }
    }
}

fn allowed_path(path: &str) -> bool {
    path.starts_with("/api/v1/assistant/")
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    fn gateway() -> (RemoteGateway, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let gateway = RemoteGateway::load(dir.path(), true, Some(9410));
        (gateway, dir)
    }

    #[tokio::test]
    async fn pairing_code_is_single_use_and_authorizes_the_token() {
        let (gateway, _dir) = gateway();
        let (code, _expires) = gateway.generate_pairing_code().await;
        let token = gateway.pair(&code, "Test phone").await.unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {token}")).unwrap(),
        );
        assert!(gateway.authorize(&headers).await);
        // The same code cannot enroll a second device.
        assert!(gateway.pair(&code, "Other").await.is_none());
    }

    #[tokio::test]
    async fn wrong_or_revoked_tokens_are_rejected() {
        let (gateway, _dir) = gateway();
        let (code, _) = gateway.generate_pairing_code().await;
        let token = gateway.pair(&code, "Phone").await.unwrap();
        let mut bad = HeaderMap::new();
        bad.insert(header::AUTHORIZATION, HeaderValue::from_static("Bearer nope"));
        assert!(!gateway.authorize(&bad).await);

        let mut good = HeaderMap::new();
        good.insert(
            header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {token}")).unwrap(),
        );
        assert!(gateway.authorize(&good).await);
        let device = gateway.status().await.devices[0].id.clone();
        assert!(gateway.revoke(&device).await);
        assert!(!gateway.authorize(&good).await);
    }

    #[test]
    fn only_assistant_paths_are_proxied() {
        assert!(allowed_path("/api/v1/assistant/sessions"));
        assert!(allowed_path("/api/v1/assistant/sessions/x/messages"));
        assert!(!allowed_path("/mcp"));
        assert!(!allowed_path("/api/v1/remote/status"));
        assert!(!allowed_path("/api/v1/plan"));
    }
}
