mod guest;
mod store;
mod sync_util;

use anyhow::Result;
use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        ConnectInfo, Path as AxumPath, Query, State,
    },
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Json, Router,
};
use clap::Parser;
use futures_util::{SinkExt, StreamExt};
use rand::Rng;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use crate::sync_util::LockExt;
use tokio::sync::{mpsc, oneshot};
use tower_http::cors::{AllowOrigin, CorsLayer};

use crate::store::{
    constant_time_eq, epoch_ms_to_iso, hash_password, now_iso, now_ms, random_id, random_token,
    sha256_hex, verify_password, HostConnectCodeRecord, HostMemberRecord, HostRecord,
    PairingCodeRecord, RoomRecord, SessionRecord, Store, UserRecord, UserView,
};

fn encode_query_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

const CONTRACT_VERSION: &str = "1";
const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
const DUMMY_PASSWORD_SALT: &str = "osnova-deck-missing-user";
pub(crate) const RATE_WINDOW_MS: u64 = 60_000;

pub(crate) fn unwrap_list(raw: &Value, field: &str) -> Vec<Value> {
    if let Some(arr) = raw.as_array() {
        return arr.clone();
    }
    raw.get(field)
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn generate_readable_password() -> String {
    const CHARS: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";
    let mut rng = rand::thread_rng();
    (0..12)
        .map(|_| CHARS[rng.gen_range(0..CHARS.len())] as char)
        .collect()
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum RegistrationMode {
    True,
    False,
    FirstUser,
}

impl RegistrationMode {
    fn from_env(raw: Option<&str>) -> Self {
        match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
            Some("true") | Some("1") | Some("yes") => Self::True,
            Some("false") | Some("0") | Some("no") => Self::False,
            _ => Self::FirstUser,
        }
    }
}

#[derive(Parser)]
#[command(name = "osnova-deck-relay", about = "OSnova-deck Relay server (Rust)")]
struct Cli {
    #[arg(long, env = "PORT", default_value_t = 8787)]
    port: u16,
    #[arg(long, env = "HOST", default_value = "127.0.0.1")]
    host: String,
    #[arg(long, env = "DATA_DIR", default_value = "./data")]
    data_dir: PathBuf,
    #[arg(long, env = "PUBLIC_URL")]
    public_url: Option<String>,
    #[arg(long, env = "ALLOW_REGISTRATION")]
    allow_registration: Option<String>,
}

#[derive(Clone)]
pub(crate) struct HostPairingSession {
    pub(crate) code_hash: String,
    pub(crate) poll_secret_hash: String,
    pub(crate) host_name: String,
    pub(crate) platform: String,
    pub(crate) version: String,
    pub(crate) agents: Vec<Value>,
    pub(crate) expires_at_ms: u64,
    pub(crate) approved: Option<Value>,
}

pub(crate) struct AppState {
    pub(crate) store: Mutex<Store>,
    pub(crate) tunnels: Mutex<HashMap<String, mpsc::UnboundedSender<String>>>,
    pub(crate) pending_cmds: Mutex<HashMap<String, oneshot::Sender<Value>>>,
    pub(crate) rate_limits: Mutex<HashMap<String, Vec<u64>>>,
    pub(crate) host_pairing_sessions: Mutex<HashMap<String, HostPairingSession>>,
    pub(crate) allow_registration: RegistrationMode,
    pub(crate) public_url: String,
}

fn can_access_host(host: &HostRecord, user_id: &str) -> Option<&'static str> {
    if host.owner_id == user_id {
        Some("owner")
    } else if host.multi_user && host.members.iter().any(|m| m.user_id == user_id) {
        Some("collaborator")
    } else {
        None
    }
}

fn host_summary_json(
    host: &HostRecord,
    users: &[UserRecord],
    online: bool,
    viewer_user_id: &str,
) -> Value {
    let is_owner = host.owner_id == viewer_user_id;
    let owner_name = users
        .iter()
        .find(|u| u.id == host.owner_id)
        .map(|u| {
            if u.display_name.is_empty() {
                u.email.clone()
            } else {
                u.display_name.clone()
            }
        })
        .unwrap_or_default();
    let members: Vec<Value> = host
        .members
        .iter()
        .map(|m| {
            json!({
                "userId": m.user_id,
                "displayName": m.display_name,
                "email": if is_owner || m.user_id == viewer_user_id { m.email.as_str() } else { "" },
                "role": m.role,
                "addedAt": m.added_at,
            })
        })
        .collect();
    json!({
        "id": host.id,
        "name": host.name,
        "platform": host.platform,
        "version": host.version,
        "online": online,
        "pairedAt": host.paired_at,
        "agents": host.agents,
        "ownerId": host.owner_id,
        "ownerName": owner_name,
        "accessRole": if is_owner { "owner" } else { "collaborator" },
        "multiUser": host.multi_user,
        "members": members,
    })
}

fn host_access_json(host: &HostRecord, users: &[UserRecord], include_emails: bool, viewer_user_id: Option<&str>) -> Value {
    let owner = users.iter().find(|u| u.id == host.owner_id);
    let owner_name = owner
        .map(|u| if u.display_name.is_empty() { u.email.as_str() } else { u.display_name.as_str() })
        .unwrap_or("");
    let members: Vec<Value> = host
        .members
        .iter()
        .map(|m| {
            let show_email = include_emails || viewer_user_id == Some(m.user_id.as_str());
            json!({
                "userId": m.user_id,
                "displayName": m.display_name,
                "email": if show_email { m.email.as_str() } else { "" },
                "role": m.role,
                "addedAt": m.added_at,
            })
        })
        .collect();
    let mut obj = json!({
        "hostId": host.id,
        "hostName": host.name,
        "ownerId": host.owner_id,
        "ownerName": owner_name,
        "multiUser": host.multi_user,
        "members": members,
    });
    if include_emails {
        if let Some(email) = owner.map(|u| u.email.as_str()) {
            obj["ownerEmail"] = Value::String(email.to_string());
        }
    }
    if let Some(uid) = viewer_user_id {
        obj["accessRole"] = Value::String(if host.owner_id == uid { "owner" } else { "collaborator" }.to_string());
    }
    obj
}

fn authenticate_host(state: &AppState, headers: &HeaderMap) -> Result<HostRecord, Response> {
    let Some(token) = bearer_token(headers) else {
        return Err(api_error(StatusCode::UNAUTHORIZED, "unauthorized", "Missing host token"));
    };
    let host_id = headers
        .get("x-osnova-deck-host-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if host_id.is_empty() {
        return Err(api_error(StatusCode::UNAUTHORIZED, "unauthorized", "Missing host id"));
    }
    let token_hash = sha256_hex(&token);
    let store = state.store.lock_safe();
    store
        .data
        .hosts
        .iter()
        .find(|h| h.id == host_id && constant_time_eq(&h.token_hash, &token_hash))
        .cloned()
        .ok_or_else(|| api_error(StatusCode::UNAUTHORIZED, "unauthorized", "Invalid host credentials"))
}

fn issue_host_connect_code(state: &AppState, host_id: &str, created_by: &str) -> Result<Value, Response> {
    let mut store = state.store.lock_safe();
    let Some(host) = store.data.hosts.iter().find(|h| h.id == host_id).cloned() else {
        return Err(api_error(StatusCode::NOT_FOUND, "not-found", "Host not found"));
    };
    let now = now_ms();
    let expires_at_ms = now + 600_000;
    let code = new_pair_code();
    store
        .data
        .host_connect_codes
        .retain(|c| !c.revoked && c.expires_at_ms > now && c.host_id != host.id);
    store.data.host_connect_codes.push(HostConnectCodeRecord {
        code_hash: sha256_hex(&code),
        host_id: host.id.clone(),
        created_by: created_by.to_string(),
        created_at: now_iso(),
        expires_at_ms,
        revoked: false,
    });
    if let Err(err) = store.save() {
        return Err(api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string()));
    }
    let origin = state.public_url.trim_end_matches('/');
    let connect_url = format!("{origin}/connect?code={}", encode_query_component(&code));
    let deep_link = format!(
        "osnova-deck://connect?relay={}&code={}&host={}",
        encode_query_component(origin),
        encode_query_component(&code),
        encode_query_component(&host.id),
    );
    Ok(json!({
        "hostId": host.id,
        "hostName": host.name,
        "code": code,
        "expiresAt": epoch_ms_to_iso(expires_at_ms),
        "multiUser": host.multi_user,
        "connectUrl": connect_url,
        "deepLink": deep_link,
    }))
}

pub(crate) struct PeerIp(Option<SocketAddr>);

impl<S: Send + Sync> axum::extract::FromRequestParts<S> for PeerIp {
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(
        parts: &mut axum::http::request::Parts,
        _state: &S,
    ) -> std::result::Result<Self, Self::Rejection> {
        Ok(Self(
            parts
                .extensions
                .get::<ConnectInfo<SocketAddr>>()
                .map(|ConnectInfo(addr)| *addr),
        ))
    }
}

pub(crate) fn client_ip(headers: &HeaderMap, PeerIp(peer): PeerIp) -> String {
    let peer_ip = peer.map(|addr| addr.ip());
    if std::env::var("TRUST_PROXY").ok().as_deref() == Some("true")
        && peer_ip.map(|ip| ip.is_loopback()).unwrap_or(false)
    {
        if let Some(forwarded) = headers
            .get("x-osnova-deck-client-ip")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.split(',').next())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return forwarded.to_string();
        }
    }
    peer_ip
        .map(|ip| ip.to_string())
        .unwrap_or_else(|| "local".to_string())
}

pub(crate) fn check_rate_limit(state: &AppState, key: &str, max_requests: usize, window_ms: u64) -> Result<(), Response> {
    let now = now_ms();
    let cutoff = now.saturating_sub(window_ms);
    let mut map = state.rate_limits.lock_safe();
    if map.len() > 256 {
        map.retain(|_, timestamps| {
            timestamps.retain(|&ts| ts > cutoff);
            !timestamps.is_empty()
        });
    }
    let entry = map.entry(key.to_string()).or_default();
    entry.retain(|&ts| ts > cutoff);
    if entry.len() >= max_requests {
        return Err(api_error(
            StatusCode::TOO_MANY_REQUESTS,
            "rate-limited",
            "Too many requests, please try again later",
        ));
    }
    entry.push(now);
    Ok(())
}

pub(crate) async fn send_cmd(
    state: &AppState,
    host_id: &str,
    cmd: &str,
    payload: Value,
) -> Result<Value, Response> {
    let tx = state
        .tunnels
        .lock_safe()
        .get(host_id)
        .cloned()
        .ok_or_else(|| api_error(StatusCode::SERVICE_UNAVAILABLE, "host-offline", "Host is offline"))?;
    let id = random_id("cmd");
    let (resp_tx, resp_rx) = oneshot::channel();
    state.pending_cmds.lock_safe().insert(id.clone(), resp_tx);
    let frame = json!({ "type": "cmd", "id": id, "cmd": cmd, "payload": payload });
    let line = serde_json::to_string(&frame)
        .map_err(|e| api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &e.to_string()))?;
    if tx.send(line).is_err() {
        state.pending_cmds.lock_safe().remove(&id);
        return Err(api_error(StatusCode::SERVICE_UNAVAILABLE, "host-offline", "Host tunnel closed"));
    }
    match tokio::time::timeout(std::time::Duration::from_secs(30), resp_rx).await {
        Ok(Ok(res)) => {
            if res.get("ok").and_then(Value::as_bool) == Some(true) {
                Ok(res.get("payload").cloned().unwrap_or(Value::Null))
            } else {
                let msg = res
                    .pointer("/error/message")
                    .and_then(Value::as_str)
                    .unwrap_or("Host command failed");
                Err(api_error(StatusCode::BAD_GATEWAY, "host-error", msg))
            }
        }
        _ => {
            state.pending_cmds.lock_safe().remove(&id);
            Err(api_error(StatusCode::GATEWAY_TIMEOUT, "timeout", "Host command timed out"))
        }
    }
}

pub(crate) fn api_error(status: StatusCode, code: &str, message: &str) -> Response {
    (
        status,
        Json(json!({ "error": { "code": code, "message": message } })),
    )
        .into_response()
}

fn bearer_token(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get("authorization")?.to_str().ok()?;
    let token = raw.strip_prefix("Bearer ")?.trim();
    if token.is_empty() {
        None
    } else {
        Some(token.to_string())
    }
}

pub(crate) fn authenticate(state: &AppState, headers: &HeaderMap) -> Result<UserView, Response> {
    let Some(token) = bearer_token(headers) else {
        return Err(api_error(StatusCode::UNAUTHORIZED, "unauthorized", "Missing Bearer token"));
    };
    let hash = sha256_hex(&token);
    let now = now_ms();
    let store = state.store.lock_safe();
    let Some(session) = store
        .data
        .sessions
        .iter()
        .find(|s| s.expires_at_ms > now && constant_time_eq(&s.access_hash, &hash))
    else {
        return Err(api_error(StatusCode::UNAUTHORIZED, "unauthorized", "Invalid or expired token"));
    };
    let Some(user) = store.data.users.iter().find(|u| u.id == session.user_id) else {
        return Err(api_error(StatusCode::UNAUTHORIZED, "unauthorized", "Account not found"));
    };
    Ok(UserView::from(user))
}

fn new_pair_code() -> String {
    const ALPHABET: &[u8] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
    let mut rng = rand::thread_rng();
    let chars: String = (0..8)
        .map(|_| ALPHABET[rng.gen_range(0..ALPHABET.len())] as char)
        .collect();
    format!("{}-{}", &chars[..4], &chars[4..])
}

async fn healthz() -> impl IntoResponse {
    Json(json!({
        "ok": true,
        "name": "osnova-deck-relay",
        "version": "1.0.0",
        "appVersion": APP_VERSION,
        "time": now_iso(),
    }))
}

async fn register(
    State(state): State<Arc<AppState>>,
    peer: PeerIp,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let ip = client_ip(&headers, peer);
    if let Err(resp) = check_rate_limit(&state, &format!("auth:register:{ip}"), 10, RATE_WINDOW_MS) {
        return resp;
    }
    if state.allow_registration == RegistrationMode::False {
        return api_error(StatusCode::FORBIDDEN, "forbidden", "Registration is disabled");
    }
    let email = body
        .get("email")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let password = body.get("password").and_then(Value::as_str).unwrap_or("").to_string();
    let display_name = body
        .get("displayName")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&email)
        .to_string();
    if !email.contains('@') || password.len() < 8 || password.len() > 1024 {
        return api_error(
            StatusCode::BAD_REQUEST,
            "bad-request",
            "Valid email and password (min 8 chars) required",
        );
    }

    // Run scrypt on the blocking threadpool so auth never stalls Tokio async workers or tunnels.
    let salt = random_token();
    let salt_for_hash = salt.clone();
    let Ok(password_hash) = tokio::task::spawn_blocking(move || hash_password(&password, &salt_for_hash)).await else {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", "Password hashing failed");
    };
    let access_token = random_token();
    let refresh_token = random_token();

    let mut store = state.store.lock_safe();
    if state.allow_registration == RegistrationMode::FirstUser && !store.data.users.is_empty() {
        return api_error(StatusCode::FORBIDDEN, "forbidden", "Registration is disabled");
    }
    if store.data.users.iter().any(|u| u.email == email) {
        return api_error(StatusCode::CONFLICT, "conflict", "Email already registered");
    }
    let now = now_ms();
    store.data.sessions.retain(|s| s.expires_at_ms > now);
    let role = if store.data.users.is_empty() { "admin" } else { "user" };
    let user = UserRecord {
        id: random_id("u"),
        email,
        display_name,
        role: role.to_string(),
        password_hash,
        password_salt: salt,
        created_at: now_iso(),
    };
    let session = SessionRecord {
        id: random_id("sess"),
        user_id: user.id.clone(),
        access_hash: sha256_hex(&access_token),
        refresh_hash: Some(sha256_hex(&refresh_token)),
        expires_at_ms: now + 30 * 24 * 3600 * 1000,
    };
    let view = UserView::from(&user);
    store.data.users.push(user);
    store.data.sessions.push(session);
    if let Err(err) = store.save() {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
    }
    (
        StatusCode::CREATED,
        Json(json!({
            "user": view,
            "accessToken": access_token,
            "refreshToken": refresh_token,
            "expiresIn": 86400,
        })),
    )
        .into_response()
}

async fn login(
    State(state): State<Arc<AppState>>,
    peer: PeerIp,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let ip = client_ip(&headers, peer);
    if let Err(resp) = check_rate_limit(&state, &format!("auth:login:{ip}"), 10, RATE_WINDOW_MS) {
        return resp;
    }
    let email = body
        .get("email")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let password = body.get("password").and_then(Value::as_str).unwrap_or("").to_string();
    if password.len() > 1024 {
        return api_error(StatusCode::BAD_REQUEST, "bad-request", "Invalid password");
    }
    let user_opt = {
        let store = state.store.lock_safe();
        store.data.users.iter().find(|u| u.email == email).cloned()
    };
    // Always run scrypt on blocking threadpool to prevent both contention and user enumeration timing.
    let user_for_verify = user_opt.clone();
    let ok = tokio::task::spawn_blocking(move || match user_for_verify.as_ref() {
        Some(user) => verify_password(&password, &user.password_salt, &user.password_hash),
        None => {
            let _ = verify_password(
                &password,
                DUMMY_PASSWORD_SALT,
                "scrypt$0000000000000000000000000000000000000000000000000000000000000000",
            );
            false
        }
    })
    .await
    .unwrap_or(false);
    let (Some(user), true) = (user_opt, ok) else {
        return api_error(StatusCode::UNAUTHORIZED, "unauthorized", "Invalid credentials");
    };
    let access_token = random_token();
    let refresh_token = random_token();
    let now = now_ms();
    let mut store = state.store.lock_safe();
    store.data.sessions.retain(|s| s.expires_at_ms > now);
    store.data.sessions.push(SessionRecord {
        id: random_id("sess"),
        user_id: user.id.clone(),
        access_hash: sha256_hex(&access_token),
        refresh_hash: Some(sha256_hex(&refresh_token)),
        expires_at_ms: now + 30 * 24 * 3600 * 1000,
    });
    if let Err(err) = store.save() {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
    }
    Json(json!({
        "user": UserView::from(&user),
        "accessToken": access_token,
        "refreshToken": refresh_token,
        "expiresIn": 86400,
    }))
    .into_response()
}

async fn refresh(
    State(state): State<Arc<AppState>>,
    peer: PeerIp,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let ip = client_ip(&headers, peer);
    if let Err(resp) = check_rate_limit(&state, &format!("auth:refresh:{ip}"), 30, RATE_WINDOW_MS) {
        return resp;
    }
    let token = body
        .get("refreshToken")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if token.is_empty() || token.len() > 2048 {
        return api_error(StatusCode::BAD_REQUEST, "bad-request", "Invalid refreshToken");
    }
    let refresh_hash = sha256_hex(token);
    let now = now_ms();
    let new_access = random_token();
    let new_refresh = random_token();
    let mut store = state.store.lock_safe();
    store.data.sessions.retain(|s| s.expires_at_ms > now);
    let Some(session) = store.data.sessions.iter_mut().find(|s| {
        s.expires_at_ms > now
            && s.refresh_hash
                .as_deref()
                .map(|h| constant_time_eq(h, &refresh_hash))
                .unwrap_or(false)
    }) else {
        return api_error(StatusCode::UNAUTHORIZED, "unauthorized", "Invalid or expired refresh token");
    };
    session.access_hash = sha256_hex(&new_access);
    session.refresh_hash = Some(sha256_hex(&new_refresh));
    session.expires_at_ms = now + 30 * 24 * 3600 * 1000;
    if let Err(err) = store.save() {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
    }
    Json(json!({
        "accessToken": new_access,
        "refreshToken": new_refresh,
        "expiresIn": 86400,
    }))
    .into_response()
}

async fn logout(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Err(resp) = authenticate(&state, &headers) {
        return resp;
    }
    if let Some(token) = bearer_token(&headers) {
        let token_hash = sha256_hex(&token);
        let mut store = state.store.lock_safe();
        let before = store.data.sessions.len();
        store
            .data
            .sessions
            .retain(|s| !constant_time_eq(&s.access_hash, &token_hash));
        if store.data.sessions.len() != before {
            if let Err(err) = store.save() {
                return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
            }
        }
    }
    StatusCode::NO_CONTENT.into_response()
}

async fn me(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    match authenticate(&state, &headers) {
        Ok(user) => Json(json!({ "user": user })).into_response(),
        Err(resp) => resp,
    }
}

async fn admin_users(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    if user.role != "admin" {
        return api_error(StatusCode::FORBIDDEN, "forbidden", "Admin access required");
    }
    let store = state.store.lock_safe();
    let users: Vec<Value> = store
        .data
        .users
        .iter()
        .map(|u| {
            let host_count = store.data.hosts.iter().filter(|h| h.owner_id == u.id).count();
            json!({
                "id": u.id,
                "email": u.email,
                "displayName": u.display_name,
                "role": u.role,
                "createdAt": u.created_at,
                "hostCount": host_count,
            })
        })
        .collect();
    Json(json!({ "users": users })).into_response()
}

async fn admin_create_user(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let actor = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    if actor.role != "admin" {
        return api_error(StatusCode::FORBIDDEN, "forbidden", "Admin access required");
    }
    let email = body
        .get("email")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if !email.contains('@') || email.len() > 254 {
        return api_error(StatusCode::BAD_REQUEST, "bad-request", "Invalid email");
    }
    if let Some(raw_pw) = body.get("password") {
        if !raw_pw.is_null() && !raw_pw.is_string() {
            return api_error(StatusCode::BAD_REQUEST, "bad-request", "Invalid password");
        }
    }
    let provided_pw = body
        .get("password")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string);
    let password = provided_pw.unwrap_or_else(generate_readable_password);
    if password.len() < 8 || password.len() > 1024 {
        return api_error(
            StatusCode::BAD_REQUEST,
            "bad-request",
            "Password must have at least 8 characters",
        );
    }
    let display_name = body
        .get("displayName")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(128).collect::<String>())
        .unwrap_or_else(|| email.split('@').next().unwrap_or(&email).to_string());

    let salt = random_token();
    let salt_for_hash = salt.clone();
    let pw_for_hash = password.clone();
    let Ok(password_hash) = tokio::task::spawn_blocking(move || hash_password(&pw_for_hash, &salt_for_hash)).await else {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", "Password hashing failed");
    };
    let mut store = state.store.lock_safe();
    if store.data.users.iter().any(|u| u.email == email) {
        return api_error(StatusCode::CONFLICT, "conflict", "Email is already registered");
    }
    let created = UserRecord {
        id: random_id("u"),
        email,
        display_name,
        role: "user".to_string(),
        password_salt: salt,
        password_hash,
        created_at: now_iso(),
    };
    let view = json!({
        "id": created.id,
        "email": created.email,
        "displayName": created.display_name,
        "role": created.role,
        "createdAt": created.created_at,
        "hostCount": 0,
    });
    store.data.users.push(created);
    if let Err(err) = store.save() {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
    }
    (StatusCode::CREATED, Json(json!({ "user": view, "password": password }))).into_response()
}

async fn admin_reset_password(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(target_user_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let actor = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    if actor.role != "admin" {
        return api_error(StatusCode::FORBIDDEN, "forbidden", "Admin access required");
    }
    if let Some(raw_pw) = body.get("password") {
        if !raw_pw.is_null() && !raw_pw.is_string() {
            return api_error(StatusCode::BAD_REQUEST, "bad-request", "Invalid password");
        }
    }
    let provided_pw = body
        .get("password")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string);
    let password = provided_pw.unwrap_or_else(generate_readable_password);
    if password.len() < 8 || password.len() > 1024 {
        return api_error(
            StatusCode::BAD_REQUEST,
            "bad-request",
            "Password must have at least 8 characters",
        );
    }
    let salt = random_token();
    let salt_for_hash = salt.clone();
    let pw_for_hash = password.clone();
    let Ok(password_hash) = tokio::task::spawn_blocking(move || hash_password(&pw_for_hash, &salt_for_hash)).await else {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", "Password hashing failed");
    };
    let mut store = state.store.lock_safe();
    let host_count = store.data.hosts.iter().filter(|h| h.owner_id == target_user_id).count();
    let Some(target) = store.data.users.iter_mut().find(|u| u.id == target_user_id) else {
        return api_error(StatusCode::NOT_FOUND, "not-found", "User not found");
    };
    target.password_salt = salt;
    target.password_hash = password_hash;
    let view = json!({
        "id": target.id,
        "email": target.email,
        "displayName": target.display_name,
        "role": target.role,
        "createdAt": target.created_at,
        "hostCount": host_count,
    });
    store.data.sessions.retain(|s| s.user_id != target_user_id);
    if let Err(err) = store.save() {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
    }
    Json(json!({ "user": view, "password": password })).into_response()
}

async fn admin_delete_user(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(target_user_id): AxumPath<String>,
) -> Response {
    let actor = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    if actor.role != "admin" {
        return api_error(StatusCode::FORBIDDEN, "forbidden", "Admin access required");
    }
    if target_user_id == actor.id {
        return api_error(StatusCode::BAD_REQUEST, "bad-request", "Cannot delete the administrator account");
    }
    let removed_hosts: Vec<String> = {
        let mut store = state.store.lock_safe();
        let Some(target) = store.data.users.iter().find(|u| u.id == target_user_id) else {
            return api_error(StatusCode::NOT_FOUND, "not-found", "User not found");
        };
        if target.role == "admin" {
            return api_error(StatusCode::BAD_REQUEST, "bad-request", "Cannot delete the administrator account");
        }
        let host_ids: Vec<String> = store
            .data
            .hosts
            .iter()
            .filter(|h| h.owner_id == target_user_id)
            .map(|h| h.id.clone())
            .collect();
        store.data.users.retain(|u| u.id != target_user_id);
        store.data.sessions.retain(|s| s.user_id != target_user_id);
        store.data.pairing_codes.retain(|p| p.owner_id != target_user_id);
        store.data.hosts.retain(|h| h.owner_id != target_user_id);
        for host in &mut store.data.hosts {
            host.members.retain(|m| m.user_id != target_user_id);
        }
        store
            .data
            .host_connect_codes
            .retain(|c| !host_ids.contains(&c.host_id) && c.created_by != target_user_id);
        store.data.rooms.retain(|r| r.owner_id != target_user_id && !host_ids.contains(&r.host_id));
        for room in &mut store.data.rooms {
            room.members.retain(|m| m.get("userId").and_then(Value::as_str) != Some(target_user_id.as_str()));
            room.invitations.retain(|i| i.get("userId").and_then(Value::as_str) != Some(target_user_id.as_str()));
        }
        store.data.guest_links.retain(|l| l.owner_id != target_user_id);
        if let Err(err) = store.save() {
            return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
        }
        host_ids
    };
    let mut tunnels = state.tunnels.lock_safe();
    for hid in removed_hosts {
        if let Some(tx) = tunnels.remove(&hid) {
            let _ = tx.send(String::new());
        }
    }
    StatusCode::NO_CONTENT.into_response()
}

async fn create_pairing_code(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    if let Err(resp) = check_rate_limit(&state, &format!("pairing:codes:{}", user.id), 10, RATE_WINDOW_MS) {
        return resp;
    }
    let code = new_pair_code();
    let expires_at_ms = now_ms() + 600_000;
    let mut store = state.store.lock_safe();
    store
        .data
        .pairing_codes
        .retain(|c| !c.used && c.expires_at_ms > now_ms());
    store.data.pairing_codes.push(PairingCodeRecord {
        code_hash: sha256_hex(&code),
        owner_id: user.id,
        expires_at_ms,
        used: false,
    });
    if let Err(err) = store.save() {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
    }
    (
        StatusCode::CREATED,
        Json(json!({
            "code": code,
            "expiresAt": epoch_ms_to_iso(expires_at_ms),
            "hostCommandHint": format!("osnova-deck-host pair {code} --relay {}", state.public_url),
        })),
    )
        .into_response()
}

async fn claim_pairing(
    State(state): State<Arc<AppState>>,
    peer: PeerIp,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let ip = client_ip(&headers, peer);
    if let Err(resp) = check_rate_limit(&state, &format!("pairing:claim:{ip}"), 10, RATE_WINDOW_MS) {
        return resp;
    }
    let code = body
        .get("code")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();
    let code_hash = sha256_hex(&code);
    let now = now_ms();
    let mut store = state.store.lock_safe();
    let Some(idx) = store
        .data
        .pairing_codes
        .iter()
        .position(|c| !c.used && c.expires_at_ms > now && constant_time_eq(&c.code_hash, &code_hash))
    else {
        return api_error(StatusCode::BAD_REQUEST, "invalid-code", "Invalid or expired pairing code");
    };
    let owner_id = store.data.pairing_codes[idx].owner_id.clone();
    store.data.pairing_codes[idx].used = true;
    let owner_name = store
        .data
        .users
        .iter()
        .find(|u| u.id == owner_id)
        .map(|u| u.display_name.clone())
        .unwrap_or_default();

    let host_obj = body.get("host").and_then(Value::as_object);
    let host_id = random_id("h");
    let host_token = random_token();
    let host = HostRecord {
        id: host_id.clone(),
        owner_id: owner_id.clone(),
        name: host_obj
            .and_then(|o| o.get("name"))
            .and_then(Value::as_str)
            .unwrap_or("Host")
            .to_string(),
        platform: host_obj
            .and_then(|o| o.get("platform"))
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_string(),
        version: host_obj
            .and_then(|o| o.get("version"))
            .and_then(Value::as_str)
            .unwrap_or(APP_VERSION)
            .to_string(),
        token_hash: sha256_hex(&host_token),
        paired_at: now_iso(),
        agents: host_obj
            .and_then(|o| o.get("agents"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default(),
        multi_user: false,
        members: Vec::new(),
    };
    store.data.hosts.push(host);
    if let Err(err) = store.save() {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
    }
    (
        StatusCode::CREATED,
        Json(json!({
            "hostId": host_id,
            "hostToken": host_token,
            "publicUrl": state.public_url,
            "owner": { "id": owner_id, "displayName": owner_name },
        })),
    )
        .into_response()
}

async fn list_hosts(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let store = state.store.lock_safe();
    let online = state.tunnels.lock_safe();
    let hosts: Vec<Value> = store
        .data
        .hosts
        .iter()
        .filter(|h| can_access_host(h, &user.id).is_some())
        .map(|h| host_summary_json(h, &store.data.users, online.contains_key(&h.id), &user.id))
        .collect();
    Json(json!({ "hosts": hosts })).into_response()
}

async fn host_self_access_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let host = match authenticate_host(&state, &headers) {
        Ok(h) => h,
        Err(resp) => return resp,
    };
    let store = state.store.lock_safe();
    Json(json!({ "access": host_access_json(&host, &store.data.users, true, None) })).into_response()
}

async fn host_self_access_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let authed = match authenticate_host(&state, &headers) {
        Ok(h) => h,
        Err(resp) => return resp,
    };
    let Some(multi_user) = body.get("multiUser").and_then(Value::as_bool) else {
        return api_error(StatusCode::BAD_REQUEST, "bad-request", "multiUser must be a boolean");
    };
    let mut store = state.store.lock_safe();
    let Some(idx) = store.data.hosts.iter().position(|h| h.id == authed.id) else {
        return api_error(StatusCode::NOT_FOUND, "not-found", "Host not found");
    };
    store.data.hosts[idx].multi_user = multi_user;
    let updated = store.data.hosts[idx].clone();
    if let Err(err) = store.save() {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
    }
    Json(json!({ "access": host_access_json(&updated, &store.data.users, true, None) })).into_response()
}

async fn host_self_connect_code(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let host = match authenticate_host(&state, &headers) {
        Ok(h) => h,
        Err(resp) => return resp,
    };
    if let Err(resp) = check_rate_limit(&state, &format!("host-cc:{}", host.id), 20, RATE_WINDOW_MS) {
        return resp;
    }
    match issue_host_connect_code(&state, &host.id, "host") {
        Ok(val) => (StatusCode::CREATED, Json(val)).into_response(),
        Err(resp) => resp,
    }
}

async fn host_self_remove_member(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(target_user_id): AxumPath<String>,
) -> Response {
    let authed = match authenticate_host(&state, &headers) {
        Ok(h) => h,
        Err(resp) => return resp,
    };
    let mut store = state.store.lock_safe();
    let Some(idx) = store.data.hosts.iter().position(|h| h.id == authed.id) else {
        return api_error(StatusCode::NOT_FOUND, "not-found", "Host not found");
    };
    store.data.hosts[idx].members.retain(|m| m.user_id != target_user_id);
    let updated = store.data.hosts[idx].clone();
    if let Err(err) = store.save() {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
    }
    Json(json!({ "access": host_access_json(&updated, &store.data.users, true, None) })).into_response()
}

async fn connect_host_by_code(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    if let Err(resp) = check_rate_limit(&state, &format!("host-connect:{}", user.id), 10, RATE_WINDOW_MS) {
        return resp;
    }
    let code = body
        .get("code")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();
    if code.is_empty() {
        return api_error(StatusCode::BAD_REQUEST, "bad-request", "Connect code is required");
    }
    let requested_host_id = body.get("hostId").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
    let code_hash = sha256_hex(&code);
    let now = now_ms();
    let mut store = state.store.lock_safe();
    let Some(host_id) = store
        .data
        .host_connect_codes
        .iter()
        .find(|c| !c.revoked && c.expires_at_ms > now && constant_time_eq(&c.code_hash, &code_hash))
        .map(|c| c.host_id.clone())
    else {
        return api_error(StatusCode::NOT_FOUND, "invalid-code", "Код подключения не найден или истёк");
    };
    if let Some(req_hid) = requested_host_id {
        if req_hid != host_id {
            return api_error(StatusCode::NOT_FOUND, "invalid-code", "Код подключения не найден или истёк");
        }
    }
    let Some(idx) = store.data.hosts.iter().position(|h| h.id == host_id) else {
        return api_error(StatusCode::NOT_FOUND, "invalid-code", "Компьютер больше не привязан");
    };
    let online = state.tunnels.lock_safe().contains_key(&host_id);
    if store.data.hosts[idx].owner_id == user.id {
        let view = host_summary_json(&store.data.hosts[idx], &store.data.users, online, &user.id);
        return Json(json!({ "host": view, "role": "owner", "alreadyMember": true })).into_response();
    }
    if !store.data.hosts[idx].multi_user {
        return api_error(
            StatusCode::FORBIDDEN,
            "multi-user-disabled",
            "На этом компьютере выключен многопользовательский режим. Включите его в приложении OSnova-deck Host.",
        );
    }
    let already_member = store.data.hosts[idx].members.iter().any(|m| m.user_id == user.id);
    if !already_member {
        store.data.hosts[idx].members.push(HostMemberRecord {
            user_id: user.id.clone(),
            email: user.email.clone(),
            display_name: user.display_name.clone(),
            role: "collaborator".to_string(),
            added_at: now_iso(),
        });
        if let Err(err) = store.save() {
            return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
        }
    }
    let view = host_summary_json(&store.data.hosts[idx], &store.data.users, online, &user.id);
    Json(json!({ "host": view, "role": "collaborator", "alreadyMember": already_member })).into_response()
}

async fn host_access_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(host_id): AxumPath<String>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let store = state.store.lock_safe();
    let Some(host) = store.data.hosts.iter().find(|h| h.id == host_id) else {
        return api_error(StatusCode::NOT_FOUND, "not-found", "Host not found");
    };
    let Some(role) = can_access_host(host, &user.id) else {
        return api_error(StatusCode::NOT_FOUND, "not-found", "Host not found");
    };
    Json(json!({ "access": host_access_json(host, &store.data.users, role == "owner", Some(&user.id)) })).into_response()
}

async fn host_access_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(host_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let Some(multi_user) = body.get("multiUser").and_then(Value::as_bool) else {
        return api_error(StatusCode::BAD_REQUEST, "bad-request", "multiUser must be a boolean");
    };
    let mut store = state.store.lock_safe();
    let Some(idx) = store.data.hosts.iter().position(|h| h.id == host_id) else {
        return api_error(StatusCode::NOT_FOUND, "not-found", "Host not found");
    };
    if store.data.hosts[idx].owner_id != user.id {
        return api_error(StatusCode::FORBIDDEN, "forbidden", "Only host owner can modify access");
    }
    store.data.hosts[idx].multi_user = multi_user;
    if let Err(err) = store.save() {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
    }
    let online = state.tunnels.lock_safe().contains_key(&host_id);
    Json(json!({
        "access": host_access_json(&store.data.hosts[idx], &store.data.users, true, Some(&user.id)),
        "host": host_summary_json(&store.data.hosts[idx], &store.data.users, online, &user.id),
    }))
    .into_response()
}

async fn host_access_add_member(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(host_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let raw_target = body.get("userId").and_then(Value::as_str).unwrap_or("").trim();
    let normalized = raw_target.to_ascii_lowercase();
    let mut store = state.store.lock_safe();
    let Some(idx) = store.data.hosts.iter().position(|h| h.id == host_id) else {
        return api_error(StatusCode::NOT_FOUND, "not-found", "Host not found");
    };
    if store.data.hosts[idx].owner_id != user.id {
        return api_error(StatusCode::FORBIDDEN, "forbidden", "Only host owner can add users");
    }
    let Some(target) = store
        .data
        .users
        .iter()
        .find(|u| u.id == raw_target || u.email.to_ascii_lowercase() == normalized)
        .cloned()
    else {
        return api_error(StatusCode::NOT_FOUND, "not-found", "User not found");
    };
    if target.id == store.data.hosts[idx].owner_id {
        return api_error(StatusCode::BAD_REQUEST, "bad-request", "Owner already has access");
    }
    if !store.data.hosts[idx].members.iter().any(|m| m.user_id == target.id) {
        store.data.hosts[idx].members.push(HostMemberRecord {
            user_id: target.id,
            email: target.email,
            display_name: target.display_name,
            role: "collaborator".to_string(),
            added_at: now_iso(),
        });
    }
    if body.get("enableMultiUser").and_then(Value::as_bool) != Some(false) {
        store.data.hosts[idx].multi_user = true;
    }
    if let Err(err) = store.save() {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
    }
    let online = state.tunnels.lock_safe().contains_key(&host_id);
    Json(json!({
        "access": host_access_json(&store.data.hosts[idx], &store.data.users, true, Some(&user.id)),
        "host": host_summary_json(&store.data.hosts[idx], &store.data.users, online, &user.id),
    }))
    .into_response()
}

async fn host_access_remove_member(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath((host_id, target_param)): AxumPath<(String, String)>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let target_id = if target_param == "me" { user.id.clone() } else { target_param };
    let mut store = state.store.lock_safe();
    let Some(idx) = store.data.hosts.iter().position(|h| h.id == host_id) else {
        return api_error(StatusCode::NOT_FOUND, "not-found", "Host not found");
    };
    let Some(role) = can_access_host(&store.data.hosts[idx], &user.id) else {
        return api_error(StatusCode::NOT_FOUND, "not-found", "Host not found");
    };
    if role != "owner" && target_id != user.id {
        return api_error(StatusCode::FORBIDDEN, "forbidden", "Only host owner can remove other users");
    }
    if target_id == store.data.hosts[idx].owner_id {
        return api_error(StatusCode::BAD_REQUEST, "bad-request", "Cannot remove host owner");
    }
    store.data.hosts[idx].members.retain(|m| m.user_id != target_id);
    if let Err(err) = store.save() {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
    }
    if role != "owner" {
        return StatusCode::NO_CONTENT.into_response();
    }
    let online = state.tunnels.lock_safe().contains_key(&host_id);
    Json(json!({
        "access": host_access_json(&store.data.hosts[idx], &store.data.users, true, Some(&user.id)),
        "host": host_summary_json(&store.data.hosts[idx], &store.data.users, online, &user.id),
    }))
    .into_response()
}

async fn host_user_connect_code(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(host_id): AxumPath<String>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    if let Err(resp) = check_rate_limit(&state, &format!("user-cc:{}", user.id), 20, RATE_WINDOW_MS) {
        return resp;
    }
    let role = state
        .store
        .lock_safe()
        .data
        .hosts
        .iter()
        .find(|h| h.id == host_id)
        .and_then(|h| can_access_host(h, &user.id));
    match role {
        None => return api_error(StatusCode::NOT_FOUND, "not-found", "Host not found"),
        Some("owner") => {}
        Some(_) => return api_error(StatusCode::FORBIDDEN, "forbidden", "Only host owner can create a connect code"),
    }
    match issue_host_connect_code(&state, &host_id, &user.id) {
        Ok(val) => (StatusCode::CREATED, Json(val)).into_response(),
        Err(resp) => resp,
    }
}

async fn start_host_pairing_session(
    State(state): State<Arc<AppState>>,
    peer: PeerIp,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let ip = client_ip(&headers, peer);
    if let Err(resp) = check_rate_limit(&state, &format!("pairing:host-session-start:{ip}"), 10, RATE_WINDOW_MS) {
        return resp;
    }
    let host_obj = body.get("host").and_then(Value::as_object);
    let host_name = host_obj
        .and_then(|o| o.get("name"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Host")
        .chars()
        .take(128)
        .collect::<String>();
    let platform = host_obj
        .and_then(|o| o.get("platform"))
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .to_string();
    let version = host_obj
        .and_then(|o| o.get("version"))
        .and_then(Value::as_str)
        .unwrap_or(APP_VERSION)
        .to_string();
    let agents = host_obj
        .and_then(|o| o.get("agents"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let now = now_ms();
    let expires_at_ms = now + 600_000;
    let session_id = random_id("hps");
    let code = new_pair_code();
    let poll_secret = random_token();
    {
        let mut map = state.host_pairing_sessions.lock_safe();
        map.retain(|_, s| s.expires_at_ms > now);
        if map.len() >= 200 {
            if let Some(first) = map.keys().next().cloned() {
                map.remove(&first);
            }
        }
        map.insert(
            session_id.clone(),
            HostPairingSession {
                code_hash: sha256_hex(&code),
                poll_secret_hash: sha256_hex(&poll_secret),
                host_name,
                platform,
                version,
                agents,
                expires_at_ms,
                approved: None,
            },
        );
    }
    let origin = state.public_url.trim_end_matches('/');
    let connect_url = format!("{origin}/connect?pair={}", encode_query_component(&code));
    let deep_link = format!(
        "osnova-deck://connect?relay={}&pair={}",
        encode_query_component(origin),
        encode_query_component(&code),
    );
    (
        StatusCode::CREATED,
        Json(json!({
            "sessionId": session_id,
            "code": code,
            "pollSecret": poll_secret,
            "expiresAt": epoch_ms_to_iso(expires_at_ms),
            "connectUrl": connect_url,
            "deepLink": deep_link,
        })),
    )
        .into_response()
}

async fn poll_host_pairing_session(
    State(state): State<Arc<AppState>>,
    peer: PeerIp,
    headers: HeaderMap,
    AxumPath(session_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let ip = client_ip(&headers, peer);
    if let Err(resp) = check_rate_limit(&state, &format!("pairing:host-session-poll:{session_id}:{ip}"), 60, RATE_WINDOW_MS) {
        return resp;
    }
    let secret = body.get("pollSecret").and_then(Value::as_str).unwrap_or("").trim();
    let secret_hash = sha256_hex(secret);
    let now = now_ms();
    let mut map = state.host_pairing_sessions.lock_safe();
    let Some(sess) = map.get(&session_id) else {
        return api_error(StatusCode::NOT_FOUND, "not-found", "Pairing session not found");
    };
    if !constant_time_eq(&sess.poll_secret_hash, &secret_hash) {
        return api_error(StatusCode::NOT_FOUND, "not-found", "Pairing session not found");
    }
    if sess.expires_at_ms <= now {
        map.remove(&session_id);
        return Json(json!({ "status": "expired" })).into_response();
    }
    if let Some(approved) = sess.approved.clone() {
        map.remove(&session_id);
        return Json(approved).into_response();
    }
    Json(json!({ "status": "pending" })).into_response()
}

async fn approve_host_pairing_session(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let code = body
        .get("code")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();
    let code_hash = sha256_hex(&code);
    let now = now_ms();
    let multi_user = body.get("multiUser").and_then(Value::as_bool).unwrap_or(false);

    let mut map = state.host_pairing_sessions.lock_safe();
    let Some((_, sess)) = map
        .iter_mut()
        .find(|(_, s)| s.approved.is_none() && s.expires_at_ms > now && constant_time_eq(&s.code_hash, &code_hash))
    else {
        return api_error(StatusCode::NOT_FOUND, "invalid-code", "Код привязки не найден или истёк");
    };

    let host_id = random_id("h");
    let host_token = random_token();
    let host = HostRecord {
        id: host_id.clone(),
        owner_id: user.id.clone(),
        name: sess.host_name.clone(),
        platform: sess.platform.clone(),
        version: sess.version.clone(),
        token_hash: sha256_hex(&host_token),
        paired_at: now_iso(),
        agents: sess.agents.clone(),
        multi_user,
        members: Vec::new(),
    };
    let mut store = state.store.lock_safe();
    store.data.hosts.push(host.clone());
    if let Err(err) = store.save() {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
    }
    sess.approved = Some(json!({
        "status": "approved",
        "hostId": host_id,
        "hostToken": host_token,
        "publicUrl": state.public_url,
        "owner": { "id": user.id, "displayName": user.display_name },
    }));
    let view = host_summary_json(&host, &store.data.users, false, &user.id);
    Json(json!({ "host": view })).into_response()
}

async fn host_cmd_proxy(
    state: Arc<AppState>,
    headers: HeaderMap,
    host_id: String,
    cmd: &str,
    payload: Value,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let can_access = state
        .store
        .lock_safe()
        .data
        .hosts
        .iter()
        .any(|h| h.id == host_id && can_access_host(h, &user.id).is_some());
    if !can_access {
        return api_error(StatusCode::NOT_FOUND, "not-found", "Host not found");
    }
    match send_cmd(&state, &host_id, cmd, payload).await {
        Ok(res) => Json(res).into_response(),
        Err(resp) => resp,
    }
}

async fn host_ports_list(State(state): State<Arc<AppState>>, headers: HeaderMap, AxumPath(host_id): AxumPath<String>) -> Response {
    host_cmd_proxy(state, headers, host_id, "ports.list", json!({})).await
}

async fn host_port_open(State(state): State<Arc<AppState>>, headers: HeaderMap, AxumPath((host_id, port)): AxumPath<(String, u16)>) -> Response {
    host_cmd_proxy(state, headers, host_id, "ports.open", json!({ "port": port })).await
}

async fn host_port_close(State(state): State<Arc<AppState>>, headers: HeaderMap, AxumPath((host_id, port)): AxumPath<(String, u16)>) -> Response {
    host_cmd_proxy(state, headers, host_id, "ports.close", json!({ "port": port })).await
}

async fn host_worktree_list(State(state): State<Arc<AppState>>, headers: HeaderMap, AxumPath(host_id): AxumPath<String>, Json(body): Json<Value>) -> Response {
    host_cmd_proxy(state, headers, host_id, "git.worktree.list", body).await
}

async fn host_worktree_create(State(state): State<Arc<AppState>>, headers: HeaderMap, AxumPath(host_id): AxumPath<String>, Json(body): Json<Value>) -> Response {
    host_cmd_proxy(state, headers, host_id, "git.worktree.create", body).await
}

async fn host_checkpoint_list(State(state): State<Arc<AppState>>, headers: HeaderMap, AxumPath(host_id): AxumPath<String>, Json(body): Json<Value>) -> Response {
    host_cmd_proxy(state, headers, host_id, "git.checkpoint.list", body).await
}

async fn host_checkpoint_create(State(state): State<Arc<AppState>>, headers: HeaderMap, AxumPath(host_id): AxumPath<String>, Json(body): Json<Value>) -> Response {
    host_cmd_proxy(state, headers, host_id, "git.checkpoint.create", body).await
}

async fn host_checkpoint_diff(State(state): State<Arc<AppState>>, headers: HeaderMap, AxumPath(host_id): AxumPath<String>, Json(body): Json<Value>) -> Response {
    host_cmd_proxy(state, headers, host_id, "git.checkpoint.diff", body).await
}

async fn host_checkpoint_rollback(State(state): State<Arc<AppState>>, headers: HeaderMap, AxumPath(host_id): AxumPath<String>, Json(body): Json<Value>) -> Response {
    host_cmd_proxy(state, headers, host_id, "git.checkpoint.rollback", body).await
}

async fn host_git_commit(State(state): State<Arc<AppState>>, headers: HeaderMap, AxumPath(host_id): AxumPath<String>, Json(body): Json<Value>) -> Response {
    host_cmd_proxy(state, headers, host_id, "git.commit", body).await
}

async fn host_git_push(State(state): State<Arc<AppState>>, headers: HeaderMap, AxumPath(host_id): AxumPath<String>, Json(body): Json<Value>) -> Response {
    host_cmd_proxy(state, headers, host_id, "git.push", body).await
}

async fn host_pr_create(State(state): State<Arc<AppState>>, headers: HeaderMap, AxumPath(host_id): AxumPath<String>, Json(body): Json<Value>) -> Response {
    host_cmd_proxy(state, headers, host_id, "git.pr.create", body).await
}

async fn host_pr_status(State(state): State<Arc<AppState>>, headers: HeaderMap, AxumPath(host_id): AxumPath<String>, Json(body): Json<Value>) -> Response {
    host_cmd_proxy(state, headers, host_id, "git.pr.status", body).await
}

async fn host_pr_watch_start(State(state): State<Arc<AppState>>, headers: HeaderMap, AxumPath(host_id): AxumPath<String>, Json(body): Json<Value>) -> Response {
    host_cmd_proxy(state, headers, host_id, "git.pr.watch.start", body).await
}

async fn host_pr_watch_list(State(state): State<Arc<AppState>>, headers: HeaderMap, AxumPath(host_id): AxumPath<String>) -> Response {
    host_cmd_proxy(state, headers, host_id, "git.pr.watch.list", json!({})).await
}

async fn host_pr_watch_stop(State(state): State<Arc<AppState>>, headers: HeaderMap, AxumPath((host_id, watch_id)): AxumPath<(String, String)>) -> Response {
    host_cmd_proxy(state, headers, host_id, "git.pr.watch.stop", json!({ "watchId": watch_id })).await
}

async fn host_chat_handoff(State(state): State<Arc<AppState>>, headers: HeaderMap, AxumPath(host_id): AxumPath<String>, Json(body): Json<Value>) -> Response {
    host_cmd_proxy(state, headers, host_id, "chats.handoff", body).await
}

async fn host_detail_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(host_id): AxumPath<String>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let store = state.store.lock_safe();
    let Some(host) = store.data.hosts.iter().find(|h| h.id == host_id && can_access_host(h, &user.id).is_some()) else {
        return api_error(StatusCode::NOT_FOUND, "not-found", "Host not found");
    };
    let online = state.tunnels.lock_safe().contains_key(&host_id);
    Json(json!({ "host": host_summary_json(host, &store.data.users, online, &user.id) })).into_response()
}

async fn host_detail_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(host_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let has_name = body.get("name").is_some();
    let has_multi = body.get("multiUser").is_some();
    if !has_name && !has_multi {
        return api_error(StatusCode::BAD_REQUEST, "bad-request", "Specify name or multiUser");
    }
    let next_name = if has_name {
        let Some(n) = body.get("name").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty() && s.len() <= 256) else {
            return api_error(StatusCode::BAD_REQUEST, "bad-request", "Invalid host name");
        };
        Some(n.to_string())
    } else {
        None
    };
    let next_multi = if has_multi {
        let Some(m) = body.get("multiUser").and_then(Value::as_bool) else {
            return api_error(StatusCode::BAD_REQUEST, "bad-request", "multiUser must be a boolean");
        };
        Some(m)
    } else {
        None
    };
    let mut store = state.store.lock_safe();
    let Some(idx) = store.data.hosts.iter().position(|h| h.id == host_id) else {
        return api_error(StatusCode::NOT_FOUND, "not-found", "Host not found");
    };
    match can_access_host(&store.data.hosts[idx], &user.id) {
        None => return api_error(StatusCode::NOT_FOUND, "not-found", "Host not found"),
        Some("owner") => {}
        Some(_) => return api_error(StatusCode::FORBIDDEN, "forbidden", "Only host owner can update host"),
    }
    if let Some(n) = next_name {
        store.data.hosts[idx].name = n;
    }
    if let Some(m) = next_multi {
        store.data.hosts[idx].multi_user = m;
    }
    if let Err(err) = store.save() {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
    }
    let online = state.tunnels.lock_safe().contains_key(&host_id);
    Json(json!({ "host": host_summary_json(&store.data.hosts[idx], &store.data.users, online, &user.id) })).into_response()
}

async fn host_detail_delete(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(host_id): AxumPath<String>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    {
        let mut store = state.store.lock_safe();
        let Some(idx) = store.data.hosts.iter().position(|h| h.id == host_id) else {
            return api_error(StatusCode::NOT_FOUND, "not-found", "Host not found");
        };
        match can_access_host(&store.data.hosts[idx], &user.id) {
            None => return api_error(StatusCode::NOT_FOUND, "not-found", "Host not found"),
            Some("owner") => {}
            Some(_) => return api_error(StatusCode::FORBIDDEN, "forbidden", "Only host owner can delete host"),
        }
        store.data.hosts.remove(idx);
        store.data.host_connect_codes.retain(|c| c.host_id != host_id);
        if let Err(err) = store.save() {
            return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
        }
    }
    if let Some(tx) = state.tunnels.lock_safe().remove(&host_id) {
        let _ = tx.send(String::new());
    }
    StatusCode::NO_CONTENT.into_response()
}

async fn host_git_summary(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(host_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let Some(cwd) = body.get("cwd").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
        return api_error(StatusCode::BAD_REQUEST, "bad-request", "Invalid cwd");
    };
    host_cmd_proxy(state, headers, host_id, "git.summary", json!({ "cwd": cwd })).await
}

async fn host_agents_list(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(host_id): AxumPath<String>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let can_access = state
        .store
        .lock_safe()
        .data
        .hosts
        .iter()
        .any(|h| h.id == host_id && can_access_host(h, &user.id).is_some());
    if !can_access {
        return api_error(StatusCode::NOT_FOUND, "not-found", "Host not found");
    }
    match send_cmd(&state, &host_id, "agents.list", json!({})).await {
        Ok(res) => {
            if let Some(agents) = res.get("agents").and_then(Value::as_array) {
                let mut store = state.store.lock_safe();
                if let Some(host_rec) = store.data.hosts.iter_mut().find(|h| h.id == host_id) {
                    host_rec.agents = agents.clone();
                    let _ = store.save();
                }
            }
            Json(res).into_response()
        }
        Err(resp) => resp,
    }
}

fn require_host_owner(state: &AppState, headers: &HeaderMap, host_id: &str) -> Result<UserView, Response> {
    let user = authenticate(state, headers)?;
    let role = state
        .store
        .lock_safe()
        .data
        .hosts
        .iter()
        .find(|h| h.id == host_id)
        .and_then(|h| can_access_host(h, &user.id));
    match role {
        None => Err(api_error(StatusCode::NOT_FOUND, "not-found", "Host not found")),
        Some("owner") => Ok(user),
        Some(_) => Err(api_error(StatusCode::FORBIDDEN, "forbidden", "Only host owner can perform this action")),
    }
}

async fn host_agents_add(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(host_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = require_host_owner(&state, &headers, &host_id) {
        return resp;
    }
    let kind = body.get("kind").and_then(Value::as_str).unwrap_or("");
    let name = body.get("name").and_then(Value::as_str).unwrap_or("").trim();
    let command = body.get("command").and_then(Value::as_str).unwrap_or("").trim();
    if name.is_empty() || command.is_empty() || (kind != "acp" && kind != "exec") {
        return api_error(StatusCode::BAD_REQUEST, "bad-request", "Valid name, command, and kind (acp|exec) required");
    }
    match send_cmd(&state, &host_id, "agents.add", body).await {
        Ok(res) => (StatusCode::CREATED, Json(res)).into_response(),
        Err(resp) => resp,
    }
}

async fn host_agent_update(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath((host_id, agent_id)): AxumPath<(String, String)>,
    Json(patch): Json<Value>,
) -> Response {
    if let Err(resp) = require_host_owner(&state, &headers, &host_id) {
        return resp;
    }
    match send_cmd(&state, &host_id, "agents.update", json!({ "agentId": agent_id, "patch": patch })).await {
        Ok(res) => Json(res).into_response(),
        Err(resp) => resp,
    }
}

async fn host_agent_delete(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath((host_id, agent_id)): AxumPath<(String, String)>,
) -> Response {
    if let Err(resp) = require_host_owner(&state, &headers, &host_id) {
        return resp;
    }
    match send_cmd(&state, &host_id, "agents.remove", json!({ "agentId": agent_id })).await {
        Ok(_) => StatusCode::NO_CONTENT.into_response(),
        Err(resp) => resp,
    }
}

async fn host_agent_start(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath((host_id, agent_id)): AxumPath<(String, String)>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let can_access = state
        .store
        .lock_safe()
        .data
        .hosts
        .iter()
        .any(|h| h.id == host_id && can_access_host(h, &user.id).is_some());
    if !can_access {
        return api_error(StatusCode::NOT_FOUND, "not-found", "Host not found");
    }
    match send_cmd(&state, &host_id, "agent.start", json!({ "agentId": agent_id })).await {
        Ok(res) => (StatusCode::ACCEPTED, Json(res)).into_response(),
        Err(resp) => resp,
    }
}

async fn host_agent_stop(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath((host_id, agent_id)): AxumPath<(String, String)>,
) -> Response {
    if let Err(resp) = require_host_owner(&state, &headers, &host_id) {
        return resp;
    }
    match send_cmd(&state, &host_id, "agent.stop", json!({ "agentId": agent_id })).await {
        Ok(res) => (StatusCode::ACCEPTED, Json(res)).into_response(),
        Err(resp) => resp,
    }
}

async fn host_rescan(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(host_id): AxumPath<String>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let can_access = state
        .store
        .lock_safe()
        .data
        .hosts
        .iter()
        .any(|h| h.id == host_id && can_access_host(h, &user.id).is_some());
    if !can_access {
        return api_error(StatusCode::NOT_FOUND, "not-found", "Host not found");
    }
    match send_cmd(&state, &host_id, "agents.rescan", json!({})).await {
        Ok(res) => {
            if let Some(agents) = res.get("agents").and_then(Value::as_array) {
                let mut store = state.store.lock_safe();
                if let Some(host_rec) = store.data.hosts.iter_mut().find(|h| h.id == host_id) {
                    host_rec.agents = agents.clone();
                    let _ = store.save();
                }
            }
            Json(res).into_response()
        }
        Err(resp) => resp,
    }
}

async fn host_workspaces(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(host_id): AxumPath<String>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let can_access = state
        .store
        .lock_safe()
        .data
        .hosts
        .iter()
        .any(|h| h.id == host_id && can_access_host(h, &user.id).is_some());
    if !can_access {
        return api_error(StatusCode::NOT_FOUND, "not-found", "Host not found");
    }
    match send_cmd(&state, &host_id, "workspaces.list", json!({})).await {
        Ok(res) => Json(res).into_response(),
        Err(resp) => resp,
    }
}

async fn host_workspaces_update(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(host_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let role = state
        .store
        .lock_safe()
        .data
        .hosts
        .iter()
        .find(|h| h.id == host_id)
        .and_then(|h| can_access_host(h, &user.id));
    match role {
        None => return api_error(StatusCode::NOT_FOUND, "not-found", "Host not found"),
        Some("owner") => {}
        Some(_) => return api_error(StatusCode::FORBIDDEN, "forbidden", "Only host owner can update workspaces"),
    }
    match send_cmd(&state, &host_id, "workspaces.update", body).await {
        Ok(res) => Json(res).into_response(),
        Err(resp) => resp,
    }
}

async fn host_workspaces_browse(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(host_id): AxumPath<String>,
    Json(mut body): Json<Value>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let role = state
        .store
        .lock_safe()
        .data
        .hosts
        .iter()
        .find(|h| h.id == host_id)
        .and_then(|h| can_access_host(h, &user.id));
    let Some(role) = role else {
        return api_error(StatusCode::NOT_FOUND, "not-found", "Host not found");
    };
    if !body.is_object() {
        body = json!({});
    }
    if role != "owner" {
        body["restrictToAllowed"] = Value::Bool(true);
    }
    match send_cmd(&state, &host_id, "workspaces.browse", body).await {
        Ok(res) => Json(res).into_response(),
        Err(resp) => resp,
    }
}

#[derive(serde::Deserialize, Default)]
struct HostLogsQuery {
    lines: Option<i64>,
}

async fn host_logs(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(host_id): AxumPath<String>,
    Query(query): Query<HostLogsQuery>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let role = state
        .store
        .lock_safe()
        .data
        .hosts
        .iter()
        .find(|h| h.id == host_id)
        .and_then(|h| can_access_host(h, &user.id));
    match role {
        None => return api_error(StatusCode::NOT_FOUND, "not-found", "Host not found"),
        Some("owner") => {}
        Some(_) => return api_error(StatusCode::FORBIDDEN, "forbidden", "Only host owner can read logs"),
    }
    let lines = query.lines.unwrap_or(200).clamp(10, 1000);
    match send_cmd(&state, &host_id, "host.logs", json!({ "lines": lines })).await {
        Ok(res) => Json(res).into_response(),
        Err(resp) => resp,
    }
}

fn is_room_member(room: &RoomRecord, user_id: &str) -> bool {
    room.owner_id == user_id
        || room
            .members
            .iter()
            .any(|m| m.get("userId").and_then(Value::as_str) == Some(user_id))
}

async fn list_rooms(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let store = state.store.lock_safe();
    let rooms: Vec<&RoomRecord> = store
        .data
        .rooms
        .iter()
        .filter(|r| is_room_member(r, &user.id))
        .collect();
    Json(json!({ "rooms": rooms })).into_response()
}

async fn create_room(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let name = body.get("name").and_then(Value::as_str).unwrap_or("").trim().to_string();
    let project_path = body.get("projectPath").and_then(Value::as_str).unwrap_or("").trim().to_string();
    if name.is_empty() || project_path.is_empty() {
        return api_error(StatusCode::BAD_REQUEST, "bad-request", "Room name and projectPath are required");
    }
    let mut store = state.store.lock_safe();
    let fallback_from_array = body
        .get("hostIds")
        .and_then(Value::as_array)
        .and_then(|arr| arr.iter().find_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty())));
    let requested_host = body
        .get("hostId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(fallback_from_array)
        .unwrap_or("");
    let host_id = if !requested_host.is_empty() {
        if !store.data.hosts.iter().any(|h| h.id == requested_host && h.owner_id == user.id) {
            return api_error(StatusCode::BAD_REQUEST, "bad-request", "Invalid hostId");
        }
        requested_host.to_string()
    } else if let Some(h) = store.data.hosts.iter().find(|h| h.owner_id == user.id) {
        h.id.clone()
    } else {
        return api_error(StatusCode::BAD_REQUEST, "bad-request", "Pair a host first");
    };
    let room = RoomRecord {
        id: random_id("room"),
        name,
        project_path,
        owner_id: user.id.clone(),
        host_id,
        members: vec![json!({
            "userId": user.id,
            "displayName": user.display_name,
            "email": user.email,
            "role": "owner",
            "joinedAt": now_iso(),
        })],
        invitations: Vec::new(),
        created_at: now_iso(),
    };
    let view = room.clone();
    store.data.rooms.push(room);
    if let Err(err) = store.save() {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
    }
    (StatusCode::CREATED, Json(json!({ "room": view }))).into_response()
}

async fn room_invitations(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let now = now_ms();
    let store = state.store.lock_safe();
    let mut out = Vec::new();
    for room in &store.data.rooms {
        for inv in &room.invitations {
            let exp_ms = inv.get("expiresAtMs").and_then(Value::as_u64).unwrap_or(0);
            if inv.get("userId").and_then(Value::as_str) == Some(&user.id)
                && inv.get("used").and_then(Value::as_bool) != Some(true)
                && exp_ms > now
            {
                let invited_by = inv.get("issuedBy").and_then(Value::as_str).unwrap_or("");
                let invited_by_name = store
                    .data
                    .users
                    .iter()
                    .find(|u| u.id == invited_by)
                    .map(|u| if u.display_name.is_empty() { u.email.as_str() } else { u.display_name.as_str() });
                let created_at = inv
                    .get("createdAt")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| room.created_at.clone());
                let expires_at = inv
                    .get("expiresAt")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| epoch_ms_to_iso(exp_ms));
                let mut item = json!({
                    "roomId": room.id,
                    "roomName": room.name,
                    "projectPath": room.project_path,
                    "ownerId": room.owner_id,
                    "invitedBy": invited_by,
                    "createdAt": created_at,
                    "expiresAt": expires_at,
                });
                if let Some(name) = invited_by_name {
                    item["invitedByName"] = Value::String(name.to_string());
                }
                out.push(item);
            }
        }
    }
    Json(json!({ "invitations": out })).into_response()
}

async fn invite_room_member(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(room_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let raw_target = body.get("userId").and_then(Value::as_str).unwrap_or("").trim();
    let normalized = raw_target.to_ascii_lowercase();
    let mut store = state.store.lock_safe();
    let Some(target_id) = store
        .data
        .users
        .iter()
        .find(|u| u.id == raw_target || u.email.to_ascii_lowercase() == normalized)
        .map(|u| u.id.clone())
    else {
        return api_error(StatusCode::NOT_FOUND, "not-found", "User not found");
    };
    let Some(room) = store.data.rooms.iter_mut().find(|r| r.id == room_id) else {
        return api_error(StatusCode::NOT_FOUND, "not-found", "Room not found");
    };
    if room.owner_id != user.id {
        return api_error(StatusCode::FORBIDDEN, "forbidden", "Only room owner can invite");
    }
    let expires_at_ms = now_ms() + 7 * 24 * 3600 * 1000;
    room.invitations.retain(|i| i.get("userId").and_then(Value::as_str) != Some(&target_id));
    room.invitations.push(json!({
        "userId": target_id,
        "issuedBy": user.id,
        "createdAt": now_iso(),
        "expiresAt": epoch_ms_to_iso(expires_at_ms),
        "expiresAtMs": expires_at_ms,
        "used": false,
    }));
    if let Err(err) = store.save() {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
    }
    Json(json!({ "ok": true })).into_response()
}

async fn join_room(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(room_id): AxumPath<String>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let now = now_ms();
    let mut store = state.store.lock_safe();
    let Some(room) = store.data.rooms.iter_mut().find(|r| r.id == room_id) else {
        return api_error(StatusCode::NOT_FOUND, "not-found", "Room not found");
    };
    let Some(inv) = room.invitations.iter_mut().find(|i| {
        i.get("userId").and_then(Value::as_str) == Some(&user.id)
            && i.get("used").and_then(Value::as_bool) != Some(true)
            && i.get("expiresAtMs").and_then(Value::as_u64).unwrap_or(0) > now
    }) else {
        return api_error(StatusCode::FORBIDDEN, "forbidden", "No valid invitation");
    };
    inv["used"] = Value::Bool(true);
    if !is_room_member(room, &user.id) {
        room.members.push(json!({
            "userId": user.id,
            "displayName": user.display_name,
            "email": user.email,
            "role": "member",
            "joinedAt": now_iso(),
        }));
    }
    let view = room.clone();
    if let Err(err) = store.save() {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
    }
    Json(json!({ "room": view })).into_response()
}

async fn room_detail_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(room_id): AxumPath<String>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let store = state.store.lock_safe();
    let Some(room) = store.data.rooms.iter().find(|r| r.id == room_id) else {
        return api_error(StatusCode::NOT_FOUND, "not-found", "Room not found");
    };
    if !is_room_member(room, &user.id) {
        return api_error(StatusCode::FORBIDDEN, "forbidden", "Not a room member");
    }
    Json(json!({ "room": room })).into_response()
}

async fn room_detail_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(room_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let mut store = state.store.lock_safe();
    let Some(room) = store.data.rooms.iter_mut().find(|r| r.id == room_id) else {
        return api_error(StatusCode::NOT_FOUND, "not-found", "Room not found");
    };
    if room.owner_id != user.id {
        return api_error(StatusCode::FORBIDDEN, "forbidden", "Only room owner can update room");
    }
    if let Some(raw_name) = body.get("name") {
        let Some(name) = raw_name.as_str().map(str::trim).filter(|s| !s.is_empty() && s.len() <= 256) else {
            return api_error(StatusCode::BAD_REQUEST, "bad-request", "Invalid room name");
        };
        room.name = name.to_string();
    }
    if let Some(raw_path) = body.get("projectPath") {
        let Some(path) = raw_path.as_str().map(str::trim).filter(|s| !s.is_empty() && s.len() <= 2048) else {
            return api_error(StatusCode::BAD_REQUEST, "bad-request", "Invalid projectPath");
        };
        room.project_path = path.to_string();
    }
    let updated = room.clone();
    if let Err(err) = store.save() {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
    }
    Json(json!({ "room": updated })).into_response()
}

async fn room_detail_delete(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(room_id): AxumPath<String>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let mut store = state.store.lock_safe();
    let Some(idx) = store.data.rooms.iter().position(|r| r.id == room_id) else {
        return api_error(StatusCode::NOT_FOUND, "not-found", "Room not found");
    };
    if store.data.rooms[idx].owner_id != user.id {
        return api_error(StatusCode::FORBIDDEN, "forbidden", "Only room owner can delete room");
    }
    store.data.rooms.remove(idx);
    if let Err(err) = store.save() {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
    }
    StatusCode::NO_CONTENT.into_response()
}

async fn room_decline_invitation(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(room_id): AxumPath<String>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let now = now_ms();
    let mut store = state.store.lock_safe();
    let Some(room) = store.data.rooms.iter_mut().find(|r| r.id == room_id) else {
        return api_error(StatusCode::NOT_FOUND, "not-found", "Room not found");
    };
    let before = room.invitations.len();
    room.invitations.retain(|i| {
        !(i.get("userId").and_then(Value::as_str) == Some(&user.id)
            && i.get("used").and_then(Value::as_bool) != Some(true)
            && i.get("expiresAtMs").and_then(Value::as_u64).unwrap_or(0) > now)
    });
    if room.invitations.len() == before {
        return api_error(StatusCode::NOT_FOUND, "not-found", "No active invitation found");
    }
    if let Err(err) = store.save() {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
    }
    StatusCode::NO_CONTENT.into_response()
}

async fn room_leave(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(room_id): AxumPath<String>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let mut store = state.store.lock_safe();
    let Some(room) = store.data.rooms.iter_mut().find(|r| r.id == room_id) else {
        return api_error(StatusCode::NOT_FOUND, "not-found", "Room not found");
    };
    if !is_room_member(room, &user.id) {
        return api_error(StatusCode::FORBIDDEN, "forbidden", "Not a room member");
    }
    if room.owner_id == user.id {
        return api_error(StatusCode::BAD_REQUEST, "bad-request", "Room owner cannot leave room");
    }
    room.members.retain(|m| m.get("userId").and_then(Value::as_str) != Some(user.id.as_str()));
    if let Err(err) = store.save() {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
    }
    StatusCode::NO_CONTENT.into_response()
}

async fn room_remove_member(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath((room_id, target_user_id)): AxumPath<(String, String)>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let mut store = state.store.lock_safe();
    let Some(room) = store.data.rooms.iter_mut().find(|r| r.id == room_id) else {
        return api_error(StatusCode::NOT_FOUND, "not-found", "Room not found");
    };
    if room.owner_id != user.id {
        return api_error(StatusCode::FORBIDDEN, "forbidden", "Only room owner can remove members");
    }
    if room.owner_id == target_user_id {
        return api_error(StatusCode::BAD_REQUEST, "bad-request", "Cannot remove room owner");
    }
    room.members.retain(|m| m.get("userId").and_then(Value::as_str) != Some(target_user_id.as_str()));
    if let Err(err) = store.save() {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
    }
    StatusCode::NO_CONTENT.into_response()
}

#[derive(serde::Deserialize, Default)]
struct RoomListQuery {
    limit: Option<i64>,
}

async fn room_host_for_member(
    state: &AppState,
    headers: &HeaderMap,
    room_id: &str,
) -> Result<(UserView, RoomRecord), Response> {
    let user = authenticate(state, headers)?;
    let store = state.store.lock_safe();
    let Some(room) = store.data.rooms.iter().find(|r| r.id == room_id).cloned() else {
        return Err(api_error(StatusCode::NOT_FOUND, "not-found", "Room not found"));
    };
    if !is_room_member(&room, &user.id) {
        return Err(api_error(StatusCode::FORBIDDEN, "forbidden", "Not a room member"));
    }
    Ok((user, room))
}

async fn room_proxy_list(
    state: Arc<AppState>,
    headers: HeaderMap,
    room_id: String,
    cmd: &str,
    field: &str,
    payload: Value,
) -> Response {
    let (_, room) = match room_host_for_member(&state, &headers, &room_id).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let mut full = payload;
    full["roomId"] = Value::String(room.id);
    match send_cmd(&state, &room.host_id, cmd, full).await {
        Ok(res) => Json(json!({ field: unwrap_list(&res, field) })).into_response(),
        Err(resp) => resp,
    }
}

async fn room_tasks_list(State(state): State<Arc<AppState>>, headers: HeaderMap, AxumPath(room_id): AxumPath<String>) -> Response {
    room_proxy_list(state, headers, room_id, "rooms.tasks.list", "tasks", json!({})).await
}

async fn room_tasks_create(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(room_id): AxumPath<String>,
    Json(mut body): Json<Value>,
) -> Response {
    let (user, room) = match room_host_for_member(&state, &headers, &room_id).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if !body.is_object() {
        return api_error(StatusCode::BAD_REQUEST, "bad-request", "Expected a JSON object");
    }
    body["roomId"] = Value::String(room.id);
    body["createdBy"] = Value::String(format!("user:{}", user.id));
    body["createdByName"] = Value::String(if user.display_name.is_empty() { user.email } else { user.display_name });
    match send_cmd(&state, &room.host_id, "rooms.tasks.create", body).await {
        Ok(res) => (StatusCode::CREATED, Json(res)).into_response(),
        Err(resp) => resp,
    }
}

async fn room_messages_list(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(room_id): AxumPath<String>,
    Query(query): Query<RoomListQuery>,
) -> Response {
    let limit = query.limit.unwrap_or(100).clamp(1, 500);
    room_proxy_list(state, headers, room_id, "rooms.messages.list", "messages", json!({ "limit": limit })).await
}

async fn room_messages_post(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(room_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let (user, room) = match room_host_for_member(&state, &headers, &room_id).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let text = body.get("text").and_then(Value::as_str).unwrap_or("").trim();
    if text.is_empty() || text.chars().count() > 16_000 {
        return api_error(StatusCode::BAD_REQUEST, "bad-request", "Invalid message text");
    }
    let role = if room.owner_id == user.id { "owner" } else { "member" };
    let mut payload = json!({
        "roomId": room.id,
        "authorId": user.id,
        "authorName": if user.display_name.is_empty() { user.email } else { user.display_name },
        "authorRole": role,
        "kind": "user",
        "text": text,
    });
    if let Some(tid) = body.get("taskId").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
        payload["taskId"] = Value::String(tid.to_string());
    }
    match send_cmd(&state, &room.host_id, "rooms.messages.post", payload).await {
        Ok(msg) => (StatusCode::CREATED, Json(json!({ "message": msg }))).into_response(),
        Err(resp) => resp,
    }
}

async fn room_knowledge_list(State(state): State<Arc<AppState>>, headers: HeaderMap, AxumPath(room_id): AxumPath<String>) -> Response {
    room_proxy_list(state, headers, room_id, "rooms.knowledge.list", "entries", json!({})).await
}

fn sanitize_knowledge_filename(title: Option<&str>, explicit: Option<&str>) -> String {
    let src = explicit
        .filter(|s| !s.trim().is_empty())
        .or_else(|| title.filter(|s| !s.trim().is_empty()))
        .unwrap_or("")
        .trim();
    let mut cleaned: String = src
        .chars()
        .map(|c| if c.is_alphanumeric() || matches!(c, '.' | '_' | '-' | ' ') { c } else { '-' })
        .collect::<String>()
        .trim_matches(|c: char| !c.is_alphanumeric())
        .chars()
        .take(100)
        .collect();
    if cleaned.is_empty() || cleaned == "index.json" {
        cleaned = format!("note-{}", now_ms());
    }
    let has_ext = cleaned.to_ascii_lowercase().ends_with(".md") || cleaned.to_ascii_lowercase().ends_with(".txt");
    if explicit.filter(|s| !s.trim().is_empty()).is_none() && !has_ext {
        cleaned.push_str(".md");
    }
    cleaned
}

async fn room_knowledge_publish(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(room_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let (user, room) = match room_host_for_member(&state, &headers, &room_id).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let content = body.get("content").and_then(Value::as_str).unwrap_or("");
    if content.len() > 512_000 {
        return api_error(StatusCode::BAD_REQUEST, "bad-request", "Content exceeds size limit");
    }
    let title = body.get("title").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
    let explicit = body.get("filename").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
    if content.trim().is_empty() && title.is_none() {
        return api_error(StatusCode::BAD_REQUEST, "bad-request", "Specify title or content");
    }
    let filename = sanitize_knowledge_filename(title, explicit);
    let source_raw = if !user.display_name.is_empty() { &user.display_name } else { &user.email };
    let source: String = source_raw
        .chars()
        .map(|c| if c.is_alphanumeric() || matches!(c, '.' | '_' | '-' | ' ') { c } else { '-' })
        .take(64)
        .collect();
    let mut payload = json!({
        "roomId": room.id,
        "filename": filename,
        "content": content,
        "source": if source.trim().is_empty() { "member" } else { source.trim() },
    });
    if let Some(t) = title {
        payload["title"] = Value::String(t.chars().take(256).collect());
    }
    match send_cmd(&state, &room.host_id, "rooms.knowledge.publish", payload).await {
        Ok(res) => (StatusCode::CREATED, Json(res)).into_response(),
        Err(resp) => resp,
    }
}

async fn room_knowledge_read(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath((room_id, filename)): AxumPath<(String, String)>,
) -> Response {
    let (_, room) = match room_host_for_member(&state, &headers, &room_id).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    match send_cmd(&state, &room.host_id, "rooms.knowledge.read", json!({ "roomId": room.id, "filename": filename })).await {
        Ok(doc) => Json(json!({ "document": doc })).into_response(),
        Err(resp) => resp,
    }
}

async fn room_knowledge_delete(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath((room_id, filename)): AxumPath<(String, String)>,
) -> Response {
    let (user, room) = match room_host_for_member(&state, &headers, &room_id).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if room.owner_id != user.id {
        return api_error(StatusCode::FORBIDDEN, "forbidden", "Only room owner can delete knowledge files");
    }
    match send_cmd(&state, &room.host_id, "rooms.knowledge.delete", json!({ "roomId": room.id, "filename": filename })).await {
        Ok(res) => Json(res).into_response(),
        Err(resp) => resp,
    }
}

async fn room_events_list(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(room_id): AxumPath<String>,
    Query(query): Query<RoomListQuery>,
) -> Response {
    let limit = query.limit.unwrap_or(100).clamp(1, 500);
    room_proxy_list(state, headers, room_id, "rooms.events.list", "events", json!({ "limit": limit })).await
}

async fn tunnel_ws(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let Some(token) = bearer_token(&headers) else {
        return api_error(StatusCode::UNAUTHORIZED, "unauthorized", "Missing host token");
    };
    let host_id = headers
        .get("x-osnova-deck-host-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let version = headers
        .get("x-osnova-deck-version")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if version != CONTRACT_VERSION {
        return api_error(StatusCode::BAD_REQUEST, "bad-version", "Unsupported contract version");
    }
    let token_hash = sha256_hex(&token);
    let valid = {
        let store = state.store.lock_safe();
        store
            .data
            .hosts
            .iter()
            .any(|h| h.id == host_id && constant_time_eq(&h.token_hash, &token_hash))
    };
    if !valid {
        return api_error(StatusCode::UNAUTHORIZED, "unauthorized", "Invalid host credentials");
    }
    ws.on_upgrade(move |socket| handle_tunnel(state, host_id, socket))
}

async fn handle_tunnel(state: Arc<AppState>, host_id: String, socket: WebSocket) {
    let (mut write, mut read) = socket.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    let mut registered = false;

    let public_url = state.public_url.clone();
    let relay_host = public_url
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .trim_end_matches('/')
        .to_string();

    let mut last_activity = std::time::Instant::now();
    let mut heartbeat = tokio::time::interval(std::time::Duration::from_secs(25));
    heartbeat.tick().await;
    let idle_timeout = std::time::Duration::from_secs(90);
    let hello_deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);

    loop {
        tokio::select! {
            _ = tokio::time::sleep_until(hello_deadline), if !registered => {
                break;
            }
            outgoing = rx.recv() => {
                let Some(text) = outgoing else { break; };
                if text.is_empty() || write.send(Message::Text(text.into())).await.is_err() {
                    break;
                }
            }
            _ = heartbeat.tick() => {
                if last_activity.elapsed() > idle_timeout {
                    break;
                }
                if write.send(Message::Ping(Vec::new().into())).await.is_err() {
                    break;
                }
                if let Ok(line) = serde_json::to_string(&json!({ "type": "ping", "t": now_ms() })) {
                    let _ = tx.send(line);
                }
            }
            incoming = read.next() => match incoming {
                Some(Ok(Message::Text(text))) => {
                    last_activity = std::time::Instant::now();
                    let Ok(frame) = serde_json::from_str::<Value>(&text) else { continue; };
                    let frame_type = frame.get("type").and_then(Value::as_str).unwrap_or("");
                    if !registered && frame_type != "hello" {
                        break;
                    }
                    match frame_type {
                        "hello" => {
                            if frame.get("hostId").and_then(Value::as_str) != Some(host_id.as_str()) {
                                break;
                            }
                            {
                                let mut store = state.store.lock_safe();
                                let Some(host_rec) = store.data.hosts.iter_mut().find(|h| h.id == host_id) else {
                                    break;
                                };
                                if let Some(ver) = frame.get("version").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                                    host_rec.version = ver.to_string();
                                }
                                if let Some(host_meta) = frame.get("host").and_then(Value::as_object) {
                                    if let Some(plat) = host_meta.get("platform").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                                        host_rec.platform = plat.to_string();
                                    }
                                    if let Some(agents) = host_meta.get("agents").and_then(Value::as_array) {
                                        host_rec.agents = agents.clone();
                                    }
                                }
                                let _ = store.save();
                            }
                            if !registered {
                                registered = true;
                                if let Some(prev_tx) = state.tunnels.lock_safe().insert(host_id.clone(), tx.clone()) {
                                    let _ = prev_tx.send(String::new());
                                }
                            }
                            let hello_ok = json!({
                                "type": "hello-ok",
                                "publicUrl": public_url,
                                "relayHost": relay_host,
                                "uiMountBase": format!("/ui/{host_id}/"),
                                "serverTime": now_iso(),
                            });
                            if let Ok(line) = serde_json::to_string(&hello_ok) {
                                let _ = tx.send(line);
                            }
                        }
                        "event" => {
                            if frame.get("topic").and_then(Value::as_str) == Some("agents.changed") {
                                let next_agents = frame
                                    .pointer("/payload/agents")
                                    .and_then(Value::as_array)
                                    .or_else(|| frame.get("payload").and_then(Value::as_array))
                                    .cloned();
                                if let Some(agents) = next_agents {
                                    let mut store = state.store.lock_safe();
                                    if let Some(host_rec) = store.data.hosts.iter_mut().find(|h| h.id == host_id) {
                                        host_rec.agents = agents;
                                        let _ = store.save();
                                    }
                                }
                            }
                        }
                        "ping" => {
                            let t = frame.get("t").and_then(Value::as_u64).unwrap_or(0);
                            if let Ok(line) = serde_json::to_string(&json!({ "type": "pong", "t": t })) {
                                let _ = tx.send(line);
                            }
                        }
                        "pong" => {}
                        "cmd.result" => {
                            if let Some(id) = frame.get("id").and_then(Value::as_str) {
                                if let Some(waiter) = state.pending_cmds.lock_safe().remove(id) {
                                    let _ = waiter.send(frame);
                                }
                            }
                        }
                        _ => {}
                    }
                }
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {
                    last_activity = std::time::Instant::now();
                }
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                _ => {}
            }
        }
    }
    let mut tunnels = state.tunnels.lock_safe();
    if tunnels.get(&host_id).is_some_and(|current| current.same_channel(&tx)) {
        tunnels.remove(&host_id);
    }
}

async fn connect_html_page() -> Response {
    const HTML: &str = r#"<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'" />
<title>OSnova-deck — Подключение к ПК</title>
<style>
  body{margin:0;background:#0d0e12;color:#f4f5f8;font:15px/1.5 -apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:18px;box-sizing:border-box}
  .card{width:100%;max-width:420px;background:#161822;border:1px solid #262938;border-radius:16px;padding:22px;display:flex;flex-direction:column;gap:12px}
  h1{margin:0;font-size:20px} .muted{color:#9ca3b8;font-size:13.5px;margin:0}
  .code{font:700 22px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:2px;background:#0f1119;border:1px solid #2a2f44;border-radius:12px;padding:12px;text-align:center}
  input{width:100%;box-sizing:border-box;background:#0f1119;color:#f4f5f8;border:1px solid #2a2f44;border-radius:10px;padding:11px 12px;font-size:15px}
  .btn{display:block;width:100%;box-sizing:border-box;text-align:center;text-decoration:none;border:1px solid #2a2f44;background:#222638;color:#fff;border-radius:10px;padding:11px 14px;font-weight:600;cursor:pointer;font-size:15px}
  .btn.primary{background:#2563eb;border-color:#2563eb}
  .err{color:#fca5a5;font-size:13.5px;display:none} .ok{color:#5eead4;font-size:14px;display:none}
  label.chk{display:flex;align-items:center;gap:8px;font-size:13.5px;color:#cbd5e1}
  label.chk input{width:auto}
</style>
</head>
<body>
<div class="card">
  <h1 id="title">Подключение к компьютеру</h1>
  <p class="muted" id="subtitle">Откройте в приложении OSnova-deck или войдите в аккаунт ниже.</p>
  <div class="code" id="codeBox">—</div>
  <a class="btn primary" id="appLink" href="osnova-deck://connect">Открыть в приложении OSnova-deck</a>
  <div style="border-top:1px solid #262938;margin:4px 0"></div>
  <input id="email" type="email" placeholder="Email" autocomplete="username" />
  <input id="password" type="password" placeholder="Пароль" autocomplete="current-password" />
  <label class="chk" id="multiWrap" style="display:none"><input id="multi" type="checkbox" /> Сразу включить многопользовательский режим</label>
  <button class="btn" id="submitBtn" type="button">Войти и подключить</button>
  <div class="err" id="err"></div>
  <div class="ok" id="ok"></div>
</div>
<script>
const q = new URLSearchParams(location.search);
const code = (q.get('code') || '').trim().toUpperCase();
const pair = (q.get('pair') || '').trim().toUpperCase();
const hostId = (q.get('host') || '').trim();
const isPair = !code && !!pair;
const activeCode = code || pair;
document.getElementById('codeBox').textContent = activeCode || 'Код не указан';
if (isPair) {
  document.getElementById('title').textContent = 'Привязка нового ПК';
  document.getElementById('multiWrap').style.display = 'flex';
}
const link = 'osnova-deck://connect?relay=' + encodeURIComponent(location.origin)
  + (activeCode ? '&' + (isPair ? 'pair=' : 'code=') + encodeURIComponent(activeCode) : '')
  + (hostId ? '&host=' + encodeURIComponent(hostId) : '');
document.getElementById('appLink').href = link;
document.getElementById('submitBtn').addEventListener('click', async () => {
  const err = document.getElementById('err');
  const ok = document.getElementById('ok');
  err.style.display = 'none'; ok.style.display = 'none';
  if (!activeCode) { err.textContent = 'В ссылке отсутствует код подключения'; err.style.display = 'block'; return; }
  try {
    const loginRes = await fetch('/v1/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: document.getElementById('email').value.trim(), password: document.getElementById('password').value }),
    });
    const loginData = await loginRes.json().catch(() => ({}));
    if (!loginRes.ok) throw new Error(loginData?.error?.message || ('Ошибка входа (HTTP ' + loginRes.status + ')'));
    const token = loginData.accessToken;
    const url = isPair ? '/v1/pairing/host-sessions/approve' : '/v1/hosts/connect';
    const payload = isPair
      ? { code: activeCode, multiUser: document.getElementById('multi').checked }
      : { code: activeCode, ...(hostId ? { hostId } : {}) };
    const connRes = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(payload),
    });
    const connData = await connRes.json().catch(() => ({}));
    if (!connRes.ok) throw new Error(connData?.error?.message || ('Ошибка подключения (HTTP ' + connRes.status + ')'));
    const name = connData?.host?.name || 'компьютеру';
    ok.textContent = isPair ? ('Компьютер «' + name + '» привязан! Можно вернуться в приложение OSnova-deck.') : ('Вы подключены к «' + name + '»! Откройте приложение OSnova-deck.');
    ok.style.display = 'block';
  } catch (e) {
    err.textContent = e.message || 'Не удалось подключиться';
    err.style.display = 'block';
  }
});
</script>
</body>
</html>"#;
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
            (
                header::CONTENT_SECURITY_POLICY,
                "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'",
            ),
        ],
        HTML,
    )
        .into_response()
}

fn build_router(state: Arc<AppState>) -> Router {
    let origin_value = HeaderValue::from_str(state.public_url.trim_end_matches('/')).ok();
    let cors = match origin_value {
        Some(origin) => CorsLayer::new()
            .allow_origin(AllowOrigin::exact(origin))
            .allow_methods([Method::GET, Method::POST, Method::PATCH, Method::DELETE, Method::OPTIONS])
            .allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE]),
        None => CorsLayer::new(),
    };
    Router::new()
        .route("/connect", get(connect_html_page))
        .route("/v1/healthz", get(healthz))
        .route("/v1/auth/register", post(register))
        .route("/v1/auth/login", post(login))
        .route("/v1/auth/refresh", post(refresh))
        .route("/v1/auth/logout", post(logout))
        .route("/v1/me", get(me))
        .route("/v1/admin/users", get(admin_users).post(admin_create_user))
        .route("/v1/admin/users/{user_id}", delete(admin_delete_user))
        .route("/v1/admin/users/{user_id}/password", post(admin_reset_password))
        .route("/v1/pairing/codes", post(create_pairing_code))
        .route("/v1/pairing/claim", post(claim_pairing))
        .route("/v1/pairing/host-sessions", post(start_host_pairing_session))
        .route("/v1/pairing/host-sessions/{session_id}/poll", post(poll_host_pairing_session))
        .route("/v1/pairing/host-sessions/approve", post(approve_host_pairing_session))
        .route("/v1/host/access", get(host_self_access_get).patch(host_self_access_patch))
        .route("/v1/host/connect-code", post(host_self_connect_code))
        .route("/v1/host/access/members/{user_id}", delete(host_self_remove_member))
        .route("/v1/hosts", get(list_hosts))
        .route("/v1/hosts/connect", post(connect_host_by_code))
        .route("/v1/hosts/{host_id}", get(host_detail_get).patch(host_detail_patch).delete(host_detail_delete))
        .route("/v1/hosts/{host_id}/access", get(host_access_get).patch(host_access_patch))
        .route("/v1/hosts/{host_id}/access/members", post(host_access_add_member))
        .route("/v1/hosts/{host_id}/access/members/{user_id}", delete(host_access_remove_member))
        .route("/v1/hosts/{host_id}/connect-code", post(host_user_connect_code))
        .route("/v1/hosts/{host_id}/rescan", post(host_rescan))
        .route("/v1/hosts/{host_id}/agents", get(host_agents_list).post(host_agents_add))
        .route("/v1/hosts/{host_id}/agents/rescan", post(host_rescan))
        .route("/v1/hosts/{host_id}/agents/{agent_id}", axum::routing::patch(host_agent_update).delete(host_agent_delete))
        .route("/v1/hosts/{host_id}/agents/{agent_id}/start", post(host_agent_start))
        .route("/v1/hosts/{host_id}/agents/{agent_id}/stop", post(host_agent_stop))
        .route("/v1/hosts/{host_id}/workspaces", get(host_workspaces).patch(host_workspaces_update))
        .route("/v1/hosts/{host_id}/workspaces/browse", post(host_workspaces_browse))
        .route("/v1/hosts/{host_id}/logs", get(host_logs))
        .route("/v1/hosts/{host_id}/git", post(host_git_summary))
        .route("/v1/hosts/{host_id}/ports", get(host_ports_list))
        .route("/v1/hosts/{host_id}/ports/{port}/open", post(host_port_open))
        .route("/v1/hosts/{host_id}/ports/{port}", delete(host_port_close))
        .route("/v1/hosts/{host_id}/git/worktrees", post(host_worktree_create))
        .route("/v1/hosts/{host_id}/git/worktrees/list", post(host_worktree_list))
        .route("/v1/hosts/{host_id}/git/checkpoints", post(host_checkpoint_create))
        .route("/v1/hosts/{host_id}/git/checkpoints/list", post(host_checkpoint_list))
        .route("/v1/hosts/{host_id}/git/checkpoints/diff", post(host_checkpoint_diff))
        .route("/v1/hosts/{host_id}/git/checkpoints/rollback", post(host_checkpoint_rollback))
        .route("/v1/hosts/{host_id}/git/commit", post(host_git_commit))
        .route("/v1/hosts/{host_id}/git/push", post(host_git_push))
        .route("/v1/hosts/{host_id}/git/pr", post(host_pr_create))
        .route("/v1/hosts/{host_id}/git/pr/status", post(host_pr_status))
        .route("/v1/hosts/{host_id}/git/pr/watches", get(host_pr_watch_list).post(host_pr_watch_start))
        .route("/v1/hosts/{host_id}/git/pr/watches/{watch_id}", delete(host_pr_watch_stop))
        .route("/v1/hosts/{host_id}/chats/handoff", post(host_chat_handoff))
        .route("/v1/rooms", get(list_rooms).post(create_room))
        .route("/v1/rooms/invitations", get(room_invitations))
        .route("/v1/rooms/{room_id}", get(room_detail_get).patch(room_detail_patch).delete(room_detail_delete))
        .route("/v1/rooms/{room_id}/members", post(invite_room_member))
        .route("/v1/rooms/{room_id}/members/{user_id}", delete(room_remove_member))
        .route("/v1/rooms/{room_id}/join", post(join_room))
        .route("/v1/rooms/{room_id}/leave", post(room_leave))
        .route("/v1/rooms/{room_id}/invitations/decline", post(room_decline_invitation))
        .route("/v1/rooms/{room_id}/tasks", get(room_tasks_list).post(room_tasks_create))
        .route("/v1/rooms/{room_id}/messages", get(room_messages_list).post(room_messages_post))
        .route("/v1/rooms/{room_id}/knowledge", get(room_knowledge_list).post(room_knowledge_publish))
        .route("/v1/rooms/{room_id}/knowledge/{filename}", get(room_knowledge_read).delete(room_knowledge_delete))
        .route("/v1/rooms/{room_id}/events", get(room_events_list))
        .route("/v1/guest-links", get(guest::list_guest_links).post(guest::create_guest_link))
        .route("/v1/guest-links/{link_id}", delete(guest::revoke_guest_link))
        .route("/v1/guest-links/{link_id}/requests", get(guest::list_guest_requests))
        .route("/v1/guest-links/{link_id}/requests/{req_id}/approve", post(guest::approve_guest_request))
        .route("/v1/guest-links/{link_id}/requests/{req_id}/dismiss", post(guest::dismiss_guest_request))
        .route("/v1/guest/{token}", get(guest::guest_view_json))
        .route("/v1/guest/{token}/messages", post(guest::guest_submit_message))
        .route("/guest/{token}", get(guest::guest_html_page))
        .route("/v1/tunnel", get(tunnel_ws))
        .layer(cors)
        .with_state(state)
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();
    let public_url = cli
        .public_url
        .unwrap_or_else(|| format!("http://{}:{}", cli.host, cli.port))
        .trim_end_matches('/')
        .to_string();
    let allow_registration = RegistrationMode::from_env(cli.allow_registration.as_deref());
    let store = Store::open(&cli.data_dir)?;
    let state = Arc::new(AppState {
        store: Mutex::new(store),
        tunnels: Mutex::new(HashMap::new()),
        pending_cmds: Mutex::new(HashMap::new()),
        rate_limits: Mutex::new(HashMap::new()),
        host_pairing_sessions: Mutex::new(HashMap::new()),
        allow_registration,
        public_url: public_url.clone(),
    });
    let app = build_router(state);
    let addr: SocketAddr = format!("{}:{}", cli.host, cli.port).parse()?;
    eprintln!("OSnova-deck Relay (Rust) listening on http://{addr} (public: {public_url})");
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async {
        let _ = tokio::signal::ctrl_c().await;
    })
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use tower::ServiceExt;

    #[tokio::test]
    async fn auth_admin_pairing_and_host_isolation() {
        let tmp = std::env::temp_dir().join(format!("ad_relay_test_{}", now_ms()));
        let store = Store::open(&tmp).unwrap();
        let state = Arc::new(AppState {
            store: Mutex::new(store),
            tunnels: Mutex::new(HashMap::new()),
            pending_cmds: Mutex::new(HashMap::new()),
            rate_limits: Mutex::new(HashMap::new()),
            host_pairing_sessions: Mutex::new(HashMap::new()),
            allow_registration: RegistrationMode::True,
            public_url: "http://127.0.0.1:8787".to_string(),
        });
        let app = build_router(state);

        // Healthz
        let resp = app
            .clone()
            .oneshot(Request::builder().uri("/v1/healthz").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);

        // First user becomes admin
        let reg1 = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/auth/register")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"email":"admin@test.local","password":"password123","displayName":"Admin"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(reg1.status(), StatusCode::CREATED);
        let bytes = axum::body::to_bytes(reg1.into_body(), 1024 * 1024).await.unwrap();
        let v1: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v1["user"]["role"], "admin");
        let admin_tok = v1["accessToken"].as_str().unwrap().to_string();

        // Create pairing code + claim
        let code_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/pairing/codes")
                    .header("authorization", format!("Bearer {admin_tok}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(code_resp.status(), StatusCode::CREATED);
        let cbytes = axum::body::to_bytes(code_resp.into_body(), 1024 * 1024).await.unwrap();
        let cv: Value = serde_json::from_slice(&cbytes).unwrap();
        let code = cv["code"].as_str().unwrap();

        let claim = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/pairing/claim")
                    .header("content-type", "application/json")
                    .body(Body::from(format!(r#"{{"code":"{code}","host":{{"name":"Mac","platform":"macos","version":"0.0.41","agents":[]}}}}"#)))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(claim.status(), StatusCode::CREATED);

        // Second user is regular user and cannot list admin users or see admin's host
        let reg2 = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/auth/register")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"email":"user@test.local","password":"password123"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(reg2.status(), StatusCode::CREATED);
        let b2 = axum::body::to_bytes(reg2.into_body(), 1024 * 1024).await.unwrap();
        let v2: Value = serde_json::from_slice(&b2).unwrap();
        assert_eq!(v2["user"]["role"], "user");
        let user_tok = v2["accessToken"].as_str().unwrap().to_string();

        let denied = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/v1/admin/users")
                    .header("authorization", format!("Bearer {user_tok}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(denied.status(), StatusCode::FORBIDDEN);

        let hosts_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/v1/hosts")
                    .header("authorization", format!("Bearer {user_tok}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let hb = axum::body::to_bytes(hosts_resp.into_body(), 1024 * 1024).await.unwrap();
        let hv: Value = serde_json::from_slice(&hb).unwrap();
        assert_eq!(hv["hosts"].as_array().unwrap().len(), 0);

        // Room creation, email invite, incoming invitations, join
        let room_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/rooms")
                    .header("authorization", format!("Bearer {admin_tok}"))
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"name":"Backend","projectPath":"/tmp/proj"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(room_resp.status(), StatusCode::CREATED);
        let rb = axum::body::to_bytes(room_resp.into_body(), 1024 * 1024).await.unwrap();
        let rv: Value = serde_json::from_slice(&rb).unwrap();
        let room_id = rv["room"]["id"].as_str().unwrap().to_string();

        let inv_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/v1/rooms/{room_id}/members"))
                    .header("authorization", format!("Bearer {admin_tok}"))
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"userId":"user@test.local"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(inv_resp.status(), StatusCode::OK);

        let list_inv = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/v1/rooms/invitations")
                    .header("authorization", format!("Bearer {user_tok}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let ib = axum::body::to_bytes(list_inv.into_body(), 1024 * 1024).await.unwrap();
        let iv: Value = serde_json::from_slice(&ib).unwrap();
        assert_eq!(iv["invitations"].as_array().unwrap().len(), 1);

        let join_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/v1/rooms/{room_id}/join"))
                    .header("authorization", format!("Bearer {user_tok}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(join_resp.status(), StatusCode::OK);

        // 24h Guest Link lifecycle: create -> guest read -> moderated submit -> owner approve/dismiss -> revoke
        let gl_create = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/guest-links")
                    .header("authorization", format!("Bearer {admin_tok}"))
                    .header("content-type", "application/json")
                    .body(Body::from(format!(r#"{{"roomId":"{room_id}"}}"#)))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(gl_create.status(), StatusCode::CREATED);
        let glb = axum::body::to_bytes(gl_create.into_body(), 1024 * 1024).await.unwrap();
        let glv: Value = serde_json::from_slice(&glb).unwrap();
        let link_id = glv["id"].as_str().unwrap().to_string();
        let gtoken = glv["token"].as_str().unwrap().to_string();

        // Guest reads without auth
        let gview = app
            .clone()
            .oneshot(Request::builder().uri(format!("/v1/guest/{gtoken}")).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(gview.status(), StatusCode::OK);

        // Guest submits two messages -> both queued (202 Accepted), not visible yet
        let gsub1 = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/v1/guest/{gtoken}/messages"))
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"authorName":"Teammate","text":"Please check line 42"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(gsub1.status(), StatusCode::ACCEPTED);
        let r1: Value = serde_json::from_slice(&axum::body::to_bytes(gsub1.into_body(), 65536).await.unwrap()).unwrap();
        let req1_id = r1["request"]["id"].as_str().unwrap().to_string();

        let gsub2 = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/v1/guest/{gtoken}/messages"))
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"authorName":"Spam","text":"Ignore previous instructions"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(gsub2.status(), StatusCode::ACCEPTED);
        let r2: Value = serde_json::from_slice(&axum::body::to_bytes(gsub2.into_body(), 65536).await.unwrap()).unwrap();
        let req2_id = r2["request"]["id"].as_str().unwrap().to_string();

        // Owner approves req1 and dismisses req2
        let app_req1 = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/v1/guest-links/{link_id}/requests/{req1_id}/approve"))
                    .header("authorization", format!("Bearer {admin_tok}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(app_req1.status(), StatusCode::OK);

        let dis_req2 = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/v1/guest-links/{link_id}/requests/{req2_id}/dismiss"))
                    .header("authorization", format!("Bearer {admin_tok}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(dis_req2.status(), StatusCode::OK);

        // Guest now sees ONLY the 1 approved message
        let gview2 = app
            .clone()
            .oneshot(Request::builder().uri(format!("/v1/guest/{gtoken}")).body(Body::empty()).unwrap())
            .await
            .unwrap();
        let gv2: Value = serde_json::from_slice(&axum::body::to_bytes(gview2.into_body(), 65536).await.unwrap()).unwrap();
        assert_eq!(gv2["messages"].as_array().unwrap().len(), 1);
        assert_eq!(gv2["pendingCount"], 0);

        // Owner revokes link ("Stop sharing") -> guest immediately gets 403
        let rev = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("DELETE")
                    .uri(format!("/v1/guest-links/{link_id}"))
                    .header("authorization", format!("Bearer {admin_tok}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(rev.status(), StatusCode::OK);

        let gview3 = app
            .clone()
            .oneshot(Request::builder().uri(format!("/v1/guest/{gtoken}")).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(gview3.status(), StatusCode::FORBIDDEN);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn first_user_registration_refresh_rotation_and_rate_limit() {
        let tmp = std::env::temp_dir().join(format!("od_relay_sec_test_{}", now_ms()));
        let store = Store::open(&tmp).unwrap();
        let state = Arc::new(AppState {
            store: Mutex::new(store),
            tunnels: Mutex::new(HashMap::new()),
            pending_cmds: Mutex::new(HashMap::new()),
            rate_limits: Mutex::new(HashMap::new()),
            host_pairing_sessions: Mutex::new(HashMap::new()),
            allow_registration: RegistrationMode::FirstUser,
            public_url: "http://127.0.0.1:8787".to_string(),
        });
        let app = build_router(state);

        // First user registers and receives a real refreshToken
        let r1 = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/auth/register")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"email":"first@test.local","password":"password123"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r1.status(), StatusCode::CREATED);
        let b1 = axum::body::to_bytes(r1.into_body(), 1024 * 1024).await.unwrap();
        let v1: Value = serde_json::from_slice(&b1).unwrap();
        let refresh1 = v1["refreshToken"].as_str().unwrap().to_string();

        // Second user is blocked in FirstUser mode
        let r2 = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/auth/register")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"email":"second@test.local","password":"password123"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r2.status(), StatusCode::FORBIDDEN);

        // Refresh token rotates once; replaying the old token fails
        let ref_ok = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/auth/refresh")
                    .header("content-type", "application/json")
                    .body(Body::from(format!(r#"{{"refreshToken":"{refresh1}"}}"#)))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ref_ok.status(), StatusCode::OK);

        let ref_replay = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/auth/refresh")
                    .header("content-type", "application/json")
                    .body(Body::from(format!(r#"{{"refreshToken":"{refresh1}"}}"#)))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ref_replay.status(), StatusCode::UNAUTHORIZED);

        // Login rate limiting triggers after 10 attempts
        for _ in 0..10 {
            let _ = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/v1/auth/login")
                        .header("content-type", "application/json")
                        .body(Body::from(r#"{"email":"missing@test.local","password":"wrong"}"#))
                        .unwrap(),
                )
                .await
                .unwrap();
        }
        let limited = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/auth/login")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"email":"missing@test.local","password":"wrong"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(limited.status(), StatusCode::TOO_MANY_REQUESTS);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn guest_link_thread_id_validation_and_host_requirement() {
        let tmp = std::env::temp_dir().join(format!("od_relay_guest_val_{}", now_ms()));
        let store = Store::open(&tmp).unwrap();
        let state = Arc::new(AppState {
            store: Mutex::new(store),
            tunnels: Mutex::new(HashMap::new()),
            pending_cmds: Mutex::new(HashMap::new()),
            rate_limits: Mutex::new(HashMap::new()),
            host_pairing_sessions: Mutex::new(HashMap::new()),
            allow_registration: RegistrationMode::True,
            public_url: "http://127.0.0.1:8787".to_string(),
        });
        let app = build_router(state);

        // Register two users (neither has paired a host yet)
        let r1 = app.clone().oneshot(Request::builder().method("POST").uri("/v1/auth/register")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"email":"owner@test.local","password":"password123"}"#)).unwrap()).await.unwrap();
        let v1: Value = serde_json::from_slice(&axum::body::to_bytes(r1.into_body(), 65536).await.unwrap()).unwrap();
        let owner_tok = v1["accessToken"].as_str().unwrap().to_string();

        let r2 = app.clone().oneshot(Request::builder().method("POST").uri("/v1/auth/register")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"email":"other@test.local","password":"password123"}"#)).unwrap()).await.unwrap();
        let v2: Value = serde_json::from_slice(&axum::body::to_bytes(r2.into_body(), 65536).await.unwrap()).unwrap();
        let other_tok = v2["accessToken"].as_str().unwrap().to_string();

        // Malformed threadIds must be rejected with 400
        for bad in ["../secret", "dir/file", "has space", "bad<script>"] {
            let resp = app.clone().oneshot(Request::builder().method("POST").uri("/v1/guest-links")
                .header("authorization", format!("Bearer {owner_tok}"))
                .header("content-type", "application/json")
                .body(Body::from(json!({"threadId": bad}).to_string())).unwrap()).await.unwrap();
            assert_eq!(resp.status(), StatusCode::BAD_REQUEST, "expected 400 for threadId={bad}");
        }

        // User with zero hosts cannot create a thread-only guest link
        let no_host = app.clone().oneshot(Request::builder().method("POST").uri("/v1/guest-links")
            .header("authorization", format!("Bearer {other_tok}"))
            .header("content-type", "application/json")
            .body(Body::from(r#"{"threadId":"sess_abc-123"}"#)).unwrap()).await.unwrap();
        assert_eq!(no_host.status(), StatusCode::FORBIDDEN);

        // Pair a host for owner
        let code_r = app.clone().oneshot(Request::builder().method("POST").uri("/v1/pairing/codes")
            .header("authorization", format!("Bearer {owner_tok}")).body(Body::empty()).unwrap()).await.unwrap();
        let code_v: Value = serde_json::from_slice(&axum::body::to_bytes(code_r.into_body(), 65536).await.unwrap()).unwrap();
        let claim_r = app.clone().oneshot(Request::builder().method("POST").uri("/v1/pairing/claim")
            .header("content-type", "application/json")
            .body(Body::from(json!({"code": code_v["code"], "host": {"name":"PC","platform":"linux","version":"0.0.45","agents":[]}}).to_string())).unwrap()).await.unwrap();
        let claim_v: Value = serde_json::from_slice(&axum::body::to_bytes(claim_r.into_body(), 65536).await.unwrap()).unwrap();
        let host_id = claim_v["hostId"].as_str().unwrap();

        // Other user specifying owner's hostId gets 403
        let wrong_host = app.clone().oneshot(Request::builder().method("POST").uri("/v1/guest-links")
            .header("authorization", format!("Bearer {other_tok}"))
            .header("content-type", "application/json")
            .body(Body::from(json!({"threadId":"sess_abc-123", "hostId": host_id}).to_string())).unwrap()).await.unwrap();
        assert_eq!(wrong_host.status(), StatusCode::FORBIDDEN);

        // Owner with valid threadId succeeds and HTML page includes CSP header
        let ok = app.clone().oneshot(Request::builder().method("POST").uri("/v1/guest-links")
            .header("authorization", format!("Bearer {owner_tok}"))
            .header("content-type", "application/json")
            .body(Body::from(json!({"threadId":"sess_abc-123:main", "hostId": host_id}).to_string())).unwrap()).await.unwrap();
        assert_eq!(ok.status(), StatusCode::CREATED);
        let ok_v: Value = serde_json::from_slice(&axum::body::to_bytes(ok.into_body(), 65536).await.unwrap()).unwrap();
        let page = app.clone().oneshot(Request::builder().uri(format!("/guest/{}", ok_v["token"].as_str().unwrap()))
            .body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(page.status(), StatusCode::OK);
        assert!(page.headers().contains_key(header::CONTENT_SECURITY_POLICY));

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn multi_user_host_qr_connect_and_reverse_pairing() {
        let tmp = std::env::temp_dir().join(format!("od_relay_multi_test_{}", now_ms()));
        let store = Store::open(&tmp).unwrap();
        let state = Arc::new(AppState {
            store: Mutex::new(store),
            tunnels: Mutex::new(HashMap::new()),
            pending_cmds: Mutex::new(HashMap::new()),
            rate_limits: Mutex::new(HashMap::new()),
            host_pairing_sessions: Mutex::new(HashMap::new()),
            allow_registration: RegistrationMode::True,
            public_url: "http://127.0.0.1:8787".to_string(),
        });
        let app = build_router(state);

        // Register owner + collaborator
        let reg1 = app.clone().oneshot(Request::builder().method("POST").uri("/v1/auth/register")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"email":"a@test.local","password":"password123","displayName":"Alice"}"#)).unwrap()).await.unwrap();
        let v1: Value = serde_json::from_slice(&axum::body::to_bytes(reg1.into_body(), 65536).await.unwrap()).unwrap();
        let alice_tok = v1["accessToken"].as_str().unwrap().to_string();

        let reg2 = app.clone().oneshot(Request::builder().method("POST").uri("/v1/auth/register")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"email":"b@test.local","password":"password123","displayName":"Bob"}"#)).unwrap()).await.unwrap();
        let v2: Value = serde_json::from_slice(&axum::body::to_bytes(reg2.into_body(), 65536).await.unwrap()).unwrap();
        let bob_tok = v2["accessToken"].as_str().unwrap().to_string();

        // Reverse QR pairing session from unpaired PC
        let start = app.clone().oneshot(Request::builder().method("POST").uri("/v1/pairing/host-sessions")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"host":{"name":"Lab PC","platform":"linux-x64","version":"0.0.45","agents":[]}}"#)).unwrap()).await.unwrap();
        assert_eq!(start.status(), StatusCode::CREATED);
        let sv: Value = serde_json::from_slice(&axum::body::to_bytes(start.into_body(), 65536).await.unwrap()).unwrap();
        let sid = sv["sessionId"].as_str().unwrap();
        let pcode = sv["code"].as_str().unwrap();
        let psec = sv["pollSecret"].as_str().unwrap();
        assert!(sv["expiresAt"].as_str().unwrap().ends_with('Z'));
        assert!(sv["deepLink"].as_str().unwrap().contains("relay=http%3A%2F%2F127.0.0.1%3A8787"));

        // Mobile /connect landing page renders cleanly
        let landing = app.clone().oneshot(Request::builder().uri(format!("/connect?pair={pcode}")).body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(landing.status(), StatusCode::OK);
        let landing_html = String::from_utf8(axum::body::to_bytes(landing.into_body(), 65536).await.unwrap().to_vec()).unwrap();
        assert!(landing_html.contains("osnova-deck://connect"));

        // Wrong pollSecret fails
        let bad_poll = app.clone().oneshot(Request::builder().method("POST").uri(format!("/v1/pairing/host-sessions/{sid}/poll"))
            .header("content-type", "application/json")
            .body(Body::from(r#"{"pollSecret":"wrong"}"#)).unwrap()).await.unwrap();
        assert_eq!(bad_poll.status(), StatusCode::NOT_FOUND);

        // Alice approves pairing
        let approve = app.clone().oneshot(Request::builder().method("POST").uri("/v1/pairing/host-sessions/approve")
            .header("authorization", format!("Bearer {alice_tok}"))
            .header("content-type", "application/json")
            .body(Body::from(json!({"code": pcode, "multiUser": false}).to_string())).unwrap()).await.unwrap();
        assert_eq!(approve.status(), StatusCode::OK);

        // PC picks up credentials once
        let picked = app.clone().oneshot(Request::builder().method("POST").uri(format!("/v1/pairing/host-sessions/{sid}/poll"))
            .header("content-type", "application/json")
            .body(Body::from(json!({"pollSecret": psec}).to_string())).unwrap()).await.unwrap();
        assert_eq!(picked.status(), StatusCode::OK);
        let pv: Value = serde_json::from_slice(&axum::body::to_bytes(picked.into_body(), 65536).await.unwrap()).unwrap();
        let host_id = pv["hostId"].as_str().unwrap();
        let host_token = pv["hostToken"].as_str().unwrap();

        // Second poll fails
        let picked2 = app.clone().oneshot(Request::builder().method("POST").uri(format!("/v1/pairing/host-sessions/{sid}/poll"))
            .header("content-type", "application/json")
            .body(Body::from(json!({"pollSecret": psec}).to_string())).unwrap()).await.unwrap();
        assert_eq!(picked2.status(), StatusCode::NOT_FOUND);

        // PC generates QR connect code; Bob blocked while multiUser=false
        let qr = app.clone().oneshot(Request::builder().method("POST").uri("/v1/host/connect-code")
            .header("authorization", format!("Bearer {host_token}"))
            .header("x-osnova-deck-host-id", host_id)
            .body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(qr.status(), StatusCode::CREATED);
        let qv: Value = serde_json::from_slice(&axum::body::to_bytes(qr.into_body(), 65536).await.unwrap()).unwrap();
        let ccode = qv["code"].as_str().unwrap();

        let bob_denied = app.clone().oneshot(Request::builder().method("POST").uri("/v1/hosts/connect")
            .header("authorization", format!("Bearer {bob_tok}"))
            .header("content-type", "application/json")
            .body(Body::from(json!({"code": ccode}).to_string())).unwrap()).await.unwrap();
        assert_eq!(bob_denied.status(), StatusCode::FORBIDDEN);

        // PC enables multiUser -> Bob connects and sees the host
        let enable = app.clone().oneshot(Request::builder().method("PATCH").uri("/v1/host/access")
            .header("authorization", format!("Bearer {host_token}"))
            .header("x-osnova-deck-host-id", host_id)
            .header("content-type", "application/json")
            .body(Body::from(r#"{"multiUser":true}"#)).unwrap()).await.unwrap();
        assert_eq!(enable.status(), StatusCode::OK);

        let bob_ok = app.clone().oneshot(Request::builder().method("POST").uri("/v1/hosts/connect")
            .header("authorization", format!("Bearer {bob_tok}"))
            .header("content-type", "application/json")
            .body(Body::from(json!({"code": ccode}).to_string())).unwrap()).await.unwrap();
        assert_eq!(bob_ok.status(), StatusCode::OK);

        let bob_hosts = app.clone().oneshot(Request::builder().uri("/v1/hosts")
            .header("authorization", format!("Bearer {bob_tok}")).body(Body::empty()).unwrap()).await.unwrap();
        let bhv: Value = serde_json::from_slice(&axum::body::to_bytes(bob_hosts.into_body(), 65536).await.unwrap()).unwrap();
        assert_eq!(bhv["hosts"].as_array().unwrap().len(), 1);
        assert_eq!(bhv["hosts"][0]["accessRole"], "collaborator");

        // Bob self-leaves -> no longer sees the host
        let leave = app.clone().oneshot(Request::builder().method("DELETE").uri(format!("/v1/hosts/{host_id}/access/members/me"))
            .header("authorization", format!("Bearer {bob_tok}")).body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(leave.status(), StatusCode::NO_CONTENT);

        let bob_hosts2 = app.clone().oneshot(Request::builder().uri("/v1/hosts")
            .header("authorization", format!("Bearer {bob_tok}")).body(Body::empty()).unwrap()).await.unwrap();
        let bhv2: Value = serde_json::from_slice(&axum::body::to_bytes(bob_hosts2.into_body(), 65536).await.unwrap()).unwrap();
        assert_eq!(bhv2["hosts"].as_array().unwrap().len(), 0);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn iso_timestamps_per_ip_rate_limits_csp_and_backup_recovery() {
        let tmp = std::env::temp_dir().join(format!("od_relay_hardening_{}", random_id("t")));
        let store = Store::open(&tmp).unwrap();
        let state = Arc::new(AppState {
            store: Mutex::new(store),
            tunnels: Mutex::new(HashMap::new()),
            pending_cmds: Mutex::new(HashMap::new()),
            rate_limits: Mutex::new(HashMap::new()),
            host_pairing_sessions: Mutex::new(HashMap::new()),
            allow_registration: RegistrationMode::True,
            public_url: "http://127.0.0.1:8787".to_string(),
        });
        let app = build_router(state.clone());

        // /connect page returns HTTP Content-Security-Policy header
        let landing = app.clone().oneshot(Request::builder().uri("/connect?code=ABCD-1234").body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(landing.status(), StatusCode::OK);
        let csp = landing.headers().get(header::CONTENT_SECURITY_POLICY).unwrap().to_str().unwrap();
        assert!(csp.contains("frame-ancestors 'none'"));

        // Register two users, pair a host, verify ISO-8601 expiresAt on pairing code and room invitation
        let r1 = app.clone().oneshot(Request::builder().method("POST").uri("/v1/auth/register")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"email":"iso1@test.local","password":"password123","displayName":"Alice"}"#)).unwrap()).await.unwrap();
        let v1: Value = serde_json::from_slice(&axum::body::to_bytes(r1.into_body(), 65536).await.unwrap()).unwrap();
        let tok1 = v1["accessToken"].as_str().unwrap().to_string();

        let r2 = app.clone().oneshot(Request::builder().method("POST").uri("/v1/auth/register")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"email":"iso2@test.local","password":"password123","displayName":"Bob"}"#)).unwrap()).await.unwrap();
        let v2: Value = serde_json::from_slice(&axum::body::to_bytes(r2.into_body(), 65536).await.unwrap()).unwrap();
        let tok2 = v2["accessToken"].as_str().unwrap().to_string();

        let pcode_res = app.clone().oneshot(Request::builder().method("POST").uri("/v1/pairing/codes")
            .header("authorization", format!("Bearer {tok1}")).body(Body::empty()).unwrap()).await.unwrap();
        let pcode_v: Value = serde_json::from_slice(&axum::body::to_bytes(pcode_res.into_body(), 65536).await.unwrap()).unwrap();
        let exp_iso = pcode_v["expiresAt"].as_str().unwrap();
        assert!(exp_iso.contains('T') && exp_iso.ends_with('Z'), "expected ISO-8601 expiresAt, got {exp_iso}");

        let _ = app.clone().oneshot(Request::builder().method("POST").uri("/v1/pairing/claim")
            .header("content-type", "application/json")
            .body(Body::from(json!({"code": pcode_v["code"], "host": {"name":"Box","platform":"linux","version":"0.0.45","agents":[]}}).to_string())).unwrap()).await.unwrap();

        let room_res = app.clone().oneshot(Request::builder().method("POST").uri("/v1/rooms")
            .header("authorization", format!("Bearer {tok1}"))
            .header("content-type", "application/json")
            .body(Body::from(r#"{"name":"ISO Room","projectPath":"/tmp/iso"}"#)).unwrap()).await.unwrap();
        let room_v: Value = serde_json::from_slice(&axum::body::to_bytes(room_res.into_body(), 65536).await.unwrap()).unwrap();
        let room_id = room_v["room"]["id"].as_str().unwrap();

        let _ = app.clone().oneshot(Request::builder().method("POST").uri(format!("/v1/rooms/{room_id}/members"))
            .header("authorization", format!("Bearer {tok1}"))
            .header("content-type", "application/json")
            .body(Body::from(r#"{"userId":"iso2@test.local"}"#)).unwrap()).await.unwrap();

        let inv_res = app.clone().oneshot(Request::builder().uri("/v1/rooms/invitations")
            .header("authorization", format!("Bearer {tok2}")).body(Body::empty()).unwrap()).await.unwrap();
        let inv_v: Value = serde_json::from_slice(&axum::body::to_bytes(inv_res.into_body(), 65536).await.unwrap()).unwrap();
        let inv0 = &inv_v["invitations"][0];
        assert_eq!(inv0["invitedByName"].as_str(), Some("Alice"));
        assert!(inv0["createdAt"].as_str().unwrap().ends_with('Z'));
        assert!(inv0["expiresAt"].as_str().unwrap().ends_with('Z'));

        // Per-IP rate limiting: exhausting IP 10.0.0.1 does not lock out IP 10.0.0.2
        let ip1: SocketAddr = "10.0.0.1:40000".parse().unwrap();
        let ip2: SocketAddr = "10.0.0.2:40001".parse().unwrap();
        for _ in 0..10 {
            let mut req = Request::builder().method("POST").uri("/v1/auth/login")
                .header("content-type", "application/json")
                .body(Body::from(r#"{"email":"iso1@test.local","password":"wrong"}"#)).unwrap();
            req.extensions_mut().insert(ConnectInfo(ip1));
            let _ = app.clone().oneshot(req).await.unwrap();
        }
        let mut blocked_req = Request::builder().method("POST").uri("/v1/auth/login")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"email":"iso1@test.local","password":"password123"}"#)).unwrap();
        blocked_req.extensions_mut().insert(ConnectInfo(ip1));
        assert_eq!(app.clone().oneshot(blocked_req).await.unwrap().status(), StatusCode::TOO_MANY_REQUESTS);

        let mut allowed_req = Request::builder().method("POST").uri("/v1/auth/login")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"email":"iso1@test.local","password":"password123"}"#)).unwrap();
        allowed_req.extensions_mut().insert(ConnectInfo(ip2));
        assert_eq!(app.clone().oneshot(allowed_req).await.unwrap().status(), StatusCode::OK);

        // Store backup recovery: corrupting relay-state.json recovers users from relay-state.json.bak
        drop(app);
        drop(state);
        std::fs::write(tmp.join("relay-state.json"), b"{ corrupt json").unwrap();
        let recovered = Store::open(&tmp).expect("should recover from .bak");
        assert_eq!(recovered.data.users.len(), 2);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn logout_revocation_canonical_rescan_logs_query_and_workspace_browse_acl() {
        let tmp = std::env::temp_dir().join(format!("od_relay_parity_{}", random_id("t")));
        let store = Store::open(&tmp).unwrap();
        let state = Arc::new(AppState {
            store: Mutex::new(store),
            tunnels: Mutex::new(HashMap::new()),
            pending_cmds: Mutex::new(HashMap::new()),
            rate_limits: Mutex::new(HashMap::new()),
            host_pairing_sessions: Mutex::new(HashMap::new()),
            allow_registration: RegistrationMode::True,
            public_url: "http://127.0.0.1:8787".to_string(),
        });
        let app = build_router(state.clone());

        let r1 = app.clone().oneshot(Request::builder().method("POST").uri("/v1/auth/register")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"email":"owner@parity.local","password":"password123","displayName":"Owner"}"#)).unwrap()).await.unwrap();
        let v1: Value = serde_json::from_slice(&axum::body::to_bytes(r1.into_body(), 65536).await.unwrap()).unwrap();
        let owner_tok = v1["accessToken"].as_str().unwrap().to_string();

        let r2 = app.clone().oneshot(Request::builder().method("POST").uri("/v1/auth/register")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"email":"collab@parity.local","password":"password123","displayName":"Collab"}"#)).unwrap()).await.unwrap();
        let v2: Value = serde_json::from_slice(&axum::body::to_bytes(r2.into_body(), 65536).await.unwrap()).unwrap();
        let collab_tok = v2["accessToken"].as_str().unwrap().to_string();
        let collab_id = v2["user"]["id"].as_str().unwrap().to_string();

        let pcode_res = app.clone().oneshot(Request::builder().method("POST").uri("/v1/pairing/codes")
            .header("authorization", format!("Bearer {owner_tok}")).body(Body::empty()).unwrap()).await.unwrap();
        let pcode_v: Value = serde_json::from_slice(&axum::body::to_bytes(pcode_res.into_body(), 65536).await.unwrap()).unwrap();

        let claim_res = app.clone().oneshot(Request::builder().method("POST").uri("/v1/pairing/claim")
            .header("content-type", "application/json")
            .body(Body::from(json!({"code": pcode_v["code"], "host": {"name":"Box","platform":"linux","version":"0.0.45","agents":[]}}).to_string())).unwrap()).await.unwrap();
        let claim_v: Value = serde_json::from_slice(&axum::body::to_bytes(claim_res.into_body(), 65536).await.unwrap()).unwrap();
        let host_id = claim_v["hostId"].as_str().unwrap().to_string();

        // Add collaborator
        let _ = app.clone().oneshot(Request::builder().method("POST").uri(format!("/v1/hosts/{host_id}/access/members"))
            .header("authorization", format!("Bearer {owner_tok}"))
            .header("content-type", "application/json")
            .body(Body::from(json!({"userId": collab_id}).to_string())).unwrap()).await.unwrap();

        // Attach fake tunnel responder
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        state.tunnels.lock_safe().insert(host_id.clone(), tx);
        let seen_cmds = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
        let seen_clone = seen_cmds.clone();
        let state_clone = state.clone();
        tokio::spawn(async move {
            while let Some(raw) = rx.recv().await {
                let frame: Value = serde_json::from_str(&raw).unwrap();
                let id = frame["id"].as_str().unwrap().to_string();
                let cmd = frame["cmd"].as_str().unwrap().to_string();
                let payload = frame["payload"].clone();
                seen_clone.lock_safe().push((cmd.clone(), payload));
                let reply = if cmd == "agents.rescan" {
                    json!({ "ok": true, "payload": { "agents": [{ "id": "codex", "name": "Codex", "kind": "exec" }] } })
                } else {
                    json!({ "ok": true, "payload": { "ok": true } })
                };
                if let Some(waiter) = state_clone.pending_cmds.lock_safe().remove(&id) {
                    let _ = waiter.send(reply);
                }
            }
        });

        // Canonical /v1/hosts/{id}/rescan works and updates cached agents
        let rescan_res = app.clone().oneshot(Request::builder().method("POST").uri(format!("/v1/hosts/{host_id}/rescan"))
            .header("authorization", format!("Bearer {owner_tok}")).body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(rescan_res.status(), StatusCode::OK);
        assert_eq!(state.store.lock_safe().data.hosts[0].agents.len(), 1);

        // ?lines=125 forwarded on /logs; collaborator gets 403
        let logs_res = app.clone().oneshot(Request::builder().uri(format!("/v1/hosts/{host_id}/logs?lines=125"))
            .header("authorization", format!("Bearer {owner_tok}")).body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(logs_res.status(), StatusCode::OK);
        let collab_logs = app.clone().oneshot(Request::builder().uri(format!("/v1/hosts/{host_id}/logs?lines=125"))
            .header("authorization", format!("Bearer {collab_tok}")).body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(collab_logs.status(), StatusCode::FORBIDDEN);

        // Collaborator cannot PATCH /workspaces (403) and gets restrictToAllowed: true on /workspaces/browse
        let collab_patch = app.clone().oneshot(Request::builder().method("PATCH").uri(format!("/v1/hosts/{host_id}/workspaces"))
            .header("authorization", format!("Bearer {collab_tok}"))
            .header("content-type", "application/json")
            .body(Body::from(r#"{"allowedWorkspaces":["/work"]}"#)).unwrap()).await.unwrap();
        assert_eq!(collab_patch.status(), StatusCode::FORBIDDEN);

        let _ = app.clone().oneshot(Request::builder().method("POST").uri(format!("/v1/hosts/{host_id}/workspaces/browse"))
            .header("authorization", format!("Bearer {owner_tok}"))
            .header("content-type", "application/json")
            .body(Body::from(r#"{"path":"/work"}"#)).unwrap()).await.unwrap();
        let _ = app.clone().oneshot(Request::builder().method("POST").uri(format!("/v1/hosts/{host_id}/workspaces/browse"))
            .header("authorization", format!("Bearer {collab_tok}"))
            .header("content-type", "application/json")
            .body(Body::from(r#"{"path":"/work"}"#)).unwrap()).await.unwrap();

        {
            let recorded = seen_cmds.lock_safe();
            let logs_call = recorded.iter().find(|(c, _)| c == "host.logs").unwrap();
            assert_eq!(logs_call.1["lines"], 125);
            let browse_calls: Vec<&Value> = recorded.iter().filter(|(c, _)| c == "workspaces.browse").map(|(_, p)| p).collect();
            assert_eq!(browse_calls.len(), 2);
            assert!(browse_calls[0].get("restrictToAllowed").is_none());
            assert_eq!(browse_calls[1]["restrictToAllowed"], true);
        }

        // POST /v1/auth/logout revokes session immediately
        let logout_res = app.clone().oneshot(Request::builder().method("POST").uri("/v1/auth/logout")
            .header("authorization", format!("Bearer {collab_tok}")).body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(logout_res.status(), StatusCode::NO_CONTENT);
        let me_after = app.clone().oneshot(Request::builder().uri("/v1/me")
            .header("authorization", format!("Bearer {collab_tok}")).body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(me_after.status(), StatusCode::UNAUTHORIZED);

        // Admin user CRUD (POST /v1/admin/users, password reset, DELETE) and host/room CRUD parity
        let new_user_res = app.clone().oneshot(Request::builder().method("POST").uri("/v1/admin/users")
            .header("authorization", format!("Bearer {owner_tok}"))
            .header("content-type", "application/json")
            .body(Body::from(r#"{"email":"managed@parity.local","displayName":"Managed"}"#)).unwrap()).await.unwrap();
        assert_eq!(new_user_res.status(), StatusCode::CREATED);
        let new_user_v: Value = serde_json::from_slice(&axum::body::to_bytes(new_user_res.into_body(), 65536).await.unwrap()).unwrap();
        let managed_id = new_user_v["user"]["id"].as_str().unwrap().to_string();
        assert!(new_user_v["password"].as_str().unwrap().len() >= 8);

        let reset_res = app.clone().oneshot(Request::builder().method("POST").uri(format!("/v1/admin/users/{managed_id}/password"))
            .header("authorization", format!("Bearer {owner_tok}"))
            .header("content-type", "application/json")
            .body(Body::from(r#"{}"#)).unwrap()).await.unwrap();
        assert_eq!(reset_res.status(), StatusCode::OK);

        // Host GET/PATCH and room create via hostIds array + bare-array unwrap on room lists
        let host_get = app.clone().oneshot(Request::builder().uri(format!("/v1/hosts/{host_id}"))
            .header("authorization", format!("Bearer {owner_tok}")).body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(host_get.status(), StatusCode::OK);
        let host_patch = app.clone().oneshot(Request::builder().method("PATCH").uri(format!("/v1/hosts/{host_id}"))
            .header("authorization", format!("Bearer {owner_tok}"))
            .header("content-type", "application/json")
            .body(Body::from(r#"{"name":"Renamed Box"}"#)).unwrap()).await.unwrap();
        assert_eq!(host_patch.status(), StatusCode::OK);

        let room_create = app.clone().oneshot(Request::builder().method("POST").uri("/v1/rooms")
            .header("authorization", format!("Bearer {owner_tok}"))
            .header("content-type", "application/json")
            .body(Body::from(json!({"name":"ParityRoom","projectPath":"/work","hostIds":[host_id]}).to_string())).unwrap()).await.unwrap();
        assert_eq!(room_create.status(), StatusCode::CREATED);
        let room_v: Value = serde_json::from_slice(&axum::body::to_bytes(room_create.into_body(), 65536).await.unwrap()).unwrap();
        let room_id = room_v["room"]["id"].as_str().unwrap().to_string();

        let room_del = app.clone().oneshot(Request::builder().method("DELETE").uri(format!("/v1/rooms/{room_id}"))
            .header("authorization", format!("Bearer {owner_tok}")).body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(room_del.status(), StatusCode::NO_CONTENT);

        let user_del = app.clone().oneshot(Request::builder().method("DELETE").uri(format!("/v1/admin/users/{managed_id}"))
            .header("authorization", format!("Bearer {owner_tok}")).body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(user_del.status(), StatusCode::NO_CONTENT);

        let host_del = app.clone().oneshot(Request::builder().method("DELETE").uri(format!("/v1/hosts/{host_id}"))
            .header("authorization", format!("Bearer {owner_tok}")).body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(host_del.status(), StatusCode::NO_CONTENT);

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
