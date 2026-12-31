#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[path = "../../desktop_url.rs"]
mod desktop_url;

use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::collections::VecDeque;
use std::io::{BufRead, BufReader};
use std::sync::Arc;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, Emitter, Manager, State,
};

trait LockExt<T> {
    fn lock_safe(&self) -> MutexGuard<'_, T>;
}

impl<T> LockExt<T> for Mutex<T> {
    fn lock_safe(&self) -> MutexGuard<'_, T> {
        self.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

const HOST_ID_HEADER: &str = "x-osnova-deck-host-id";

#[derive(Debug, Clone)]
struct PendingQrPairing {
    relay: String,
    host_name: String,
    session_id: String,
    poll_secret: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopPrefs {
    #[serde(default)]
    auto_start: bool,
    #[serde(default = "default_true")]
    minimize_to_tray: bool,
    #[serde(default)]
    start_minimized: bool,
}

fn default_true() -> bool {
    true
}

impl Default for DesktopPrefs {
    fn default() -> Self {
        Self {
            auto_start: false,
            minimize_to_tray: true,
            start_minimized: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActionResult {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

struct AppState {
    changes: Mutex<()>,
    monitor: Mutex<Arc<Mutex<Monitor>>>,
    home: PathBuf,
    prefs: Mutex<DesktopPrefs>,
    busy: Mutex<Option<String>>,
    last_error: Mutex<Option<String>>,
    daemon: Mutex<Option<Child>>,
    qr_pairing: Mutex<Option<PendingQrPairing>>,
    http: Client,
}

fn make_http_client() -> Client {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(15))
        .build()
        .expect("reqwest client")
}

fn machine_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            Command::new("hostname")
                .output()
                .ok()
                .filter(|o| o.status.success())
                .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| "OSnova-deck Host".to_string())
}

fn default_workspaces() -> Vec<String> {
    let base = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."));
    ["Documents", "Desktop", "Projects"]
        .into_iter()
        .map(|sub| base.join(sub).to_string_lossy().to_string())
        .collect()
}

fn now_iso_utc() -> String {
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let total_secs = (ms / 1000) as i64;
    let millis = ms % 1000;
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if month <= 2 { 1 } else { 0 };
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

fn normalize_relay_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let parsed = url::Url::parse(trimmed).map_err(|_| "Укажите корректный URL Relay (например, https://relay.example.com)".to_string())?;
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return Err("Адрес Relay должен начинаться с https:// или http://".to_string());
    }
    let host = parsed.host_str().ok_or_else(|| "Укажите хост Relay-сервера".to_string())?;
    if scheme == "http" && !matches!(host, "127.0.0.1" | "localhost" | "::1") {
        return Err("Для удалённого Relay используйте https://".to_string());
    }
    let mut origin = format!("{scheme}://{host}");
    if let Some(port) = parsed.port() {
        origin.push_str(&format!(":{port}"));
    }
    Ok(origin)
}

fn read_host_auth(home: &PathBuf) -> Result<(String, String, String), String> {
    let cfg = read_config(home).ok_or_else(|| "Компьютер не привязан".to_string())?;
    let relay = cfg.get("relayUrl").and_then(Value::as_str).unwrap_or("").trim_end_matches('/').to_string();
    let host_id = cfg.get("hostId").and_then(Value::as_str).unwrap_or("").to_string();
    let token = cfg.get("hostToken").and_then(Value::as_str).unwrap_or("").to_string();
    if relay.is_empty() || host_id.is_empty() || token.is_empty() {
        return Err("Конфигурация хоста неполная — перепривяжите компьютер".to_string());
    }
    Ok((relay, host_id, token))
}

fn friendly_relay_error(status: u16, body: &Value) -> String {
    if let Some(msg) = body
        .get("error")
        .and_then(|e| e.get("message"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return msg.to_string();
    }
    match status {
        401 => "Токен хоста не принят Relay-сервером. Перепривяжите компьютер.".to_string(),
        429 => "Слишком много запросов. Подождите несколько секунд.".to_string(),
        _ => format!("Ошибка Relay (HTTP {status})"),
    }
}

fn find_daemon_binary() -> Option<PathBuf> {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let sibling = dir.join(if cfg!(windows) { "osnova-deck-host.exe" } else { "osnova-deck-host" });
            if sibling.is_file() {
                return Some(sibling);
            }
            // Dev layout: rust/osnova-deck-host-tauri/target/release/ -> rust/osnova-deck-host/target/release/
            let dev = dir.join("../../../osnova-deck-host/target/release/osnova-deck-host");
            if dev.is_file() {
                return Some(dev);
            }
        }
    }
    None
}

#[derive(Default)]
struct Monitor {
    online: bool,
    logs: VecDeque<String>,
}

impl Monitor {
    fn record(&mut self, line: String) {
        if line.starts_with("Relay tunnel online (hostId=") {
            self.online = true;
        } else if line.starts_with("Tunnel disconnected:") || line.starts_with("Reconnecting in ") {
            self.online = false;
        }
        if self.logs.len() == 200 { self.logs.pop_front(); }
        self.logs.push_back(line);
    }
}

fn ensure_daemon(state: &AppState) {
    let mut guard = state.daemon.lock_safe();
    if let Some(child) = guard.as_mut() {
        if let Ok(None) = child.try_wait() {
            return;
        }
    }
    *guard = None;
    if !state.home.join("config.json").exists() {
        return;
    }
    if let Some(bin) = find_daemon_binary() {
        if let Ok(mut child) = Command::new(bin)
            .arg("run")
            .env("OSNOVA_DECK_HOME", &state.home)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
        {
            let monitor = Arc::new(Mutex::new(Monitor::default()));
            *state.monitor.lock_safe() = monitor.clone();
            if let Some(stderr) = child.stderr.take() {
                std::thread::spawn(move || {
                    for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                        monitor.lock_safe().record(line);
                    }
                });
            }
            *guard = Some(child);
        }
    }
}

fn stop_daemon(state: &AppState) -> Result<bool, String> {
    let mut guard = state.daemon.lock_safe();
    let Some(child) = guard.as_mut() else { return Ok(false); };
    let running = child.try_wait().map_err(|e| e.to_string())?.is_none();
    if running {
        child.kill().map_err(|e| e.to_string())?;
        child.wait().map_err(|e| e.to_string())?;
    }
    *guard = None;
    Ok(running)
}

fn osnova_deck_home() -> PathBuf {
    if let Ok(custom) = std::env::var("OSNOVA_DECK_HOME") {
        if !custom.trim().is_empty() {
            return PathBuf::from(custom);
        }
    }
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home).join(".osnova-deck")
}

fn read_config(home: &PathBuf) -> Option<Value> {
    let raw = fs::read_to_string(home.join("config.json")).ok()?;
    serde_json::from_str(&raw).ok()
}

fn load_prefs(home: &PathBuf) -> DesktopPrefs {
    fs::read_to_string(home.join("desktop-prefs.json"))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn save_prefs(home: &PathBuf, prefs: &DesktopPrefs) -> Result<(), String> {
    fs::create_dir_all(home).map_err(|e| e.to_string())?;
    let path = home.join("desktop-prefs.json");
    let tmp = home.join(format!("desktop-prefs.json.{}.tmp", std::process::id()));
    let data = serde_json::to_string_pretty(prefs).map_err(|e| e.to_string())?;
    fs::write(&tmp, data).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    let res = fs::rename(&tmp, &path);
    if res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    res.map_err(|e| e.to_string())
}

fn write_config(home: &PathBuf, value: &Value) -> Result<(), String> {
    fs::create_dir_all(home).map_err(|e| e.to_string())?;
    let path = home.join("config.json");
    let tmp = home.join(format!("config.json.{}.tmp", std::process::id()));
    let data = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    fs::write(&tmp, data).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    Ok(())
}

fn build_state_json(state: &AppState) -> Value {
    let cfg = read_config(&state.home);
    let paired = cfg.is_some();
    let config_view = cfg.as_ref().map(|c| {
        json!({
            "relayUrl": c.get("relayUrl").and_then(Value::as_str).unwrap_or(""),
            "hostId": c.get("hostId").and_then(Value::as_str).unwrap_or(""),
            "hostName": c.get("hostName").and_then(Value::as_str).unwrap_or(""),
            "version": c.get("version").and_then(Value::as_str).unwrap_or(env!("CARGO_PKG_VERSION")),
            "allowedWorkspaces": c.get("allowedWorkspaces").cloned().unwrap_or_else(|| json!([])),
            "pairedAt": c.get("pairedAt").and_then(Value::as_str).unwrap_or(""),
        })
    });
    let agents = cfg
        .as_ref()
        .and_then(|c| c.get("agents"))
        .cloned()
        .unwrap_or_else(|| json!([]));
    let prefs = state.prefs.lock_safe().clone();
    let busy = state.busy.lock_safe().clone();
    let last_error = state.last_error.lock_safe().clone();

    let daemon_running = state
        .daemon
        .lock_safe()
        .as_mut()
        .map(|c| matches!(c.try_wait(), Ok(None)))
        .unwrap_or(false);

    let monitor = state.monitor.lock_safe();
    let monitor = monitor.lock_safe();
    let host_version = cfg
        .as_ref()
        .and_then(|c| c.get("version"))
        .and_then(Value::as_str)
        .unwrap_or(env!("CARGO_PKG_VERSION"));
    json!({
        "paired": paired,
        "appVersion": env!("CARGO_PKG_VERSION"),
        "hostVersion": host_version,
        "platform": format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH),
        "machineName": machine_name(),
        "home": state.home.to_string_lossy(),
        "config": config_view,
        "daemon": {
            "running": daemon_running,
            "owned": daemon_running,
            "tunnel": if daemon_running && monitor.online { "online" } else if daemon_running { "connecting" } else if paired { "offline" } else { "stopped" }
        },
        "agents": agents,
        "logs": monitor.logs,
        "prefs": prefs,
        "deepLink": Value::Null,
        "busy": busy,
        "lastError": last_error,
    })
}

fn emit_state(app: &AppHandle, state: &AppState) {
    let _ = app.emit("state", build_state_json(state));
}

#[tauri::command]
fn state_get(state: State<'_, AppState>) -> Value {
    build_state_json(&state)
}

fn edit_config(state: &AppState, edit: impl FnOnce(&mut Value)) -> Result<(), String> {
    let restart = stop_daemon(state)?;
    let result = (|| {
        let mut cfg = read_config(&state.home).ok_or("Компьютер не привязан")?;
        edit(&mut cfg);
        write_config(&state.home, &cfg)
    })();
    if restart { ensure_daemon(state); }
    result
}

#[tauri::command]
fn host_rename(app: AppHandle, state: State<'_, AppState>, name: String) -> ActionResult {
    let clean = name.trim();
    if clean.is_empty() {
        return ActionResult { ok: false, message: None, error: Some("Укажите имя компьютера".into()) };
    }
    let _change = state.changes.lock_safe();
    let result = edit_config(&state, |cfg| cfg["hostName"] = Value::String(clean.to_string()));
    if let Err(err) = result { return ActionResult { ok: false, message: None, error: Some(err) }; }
    emit_state(&app, &state);
    ActionResult { ok: true, message: Some("Имя сохранено".into()), error: None }
}

#[tauri::command]
fn workspace_remove(app: AppHandle, state: State<'_, AppState>, path: String) -> ActionResult {
    let _change = state.changes.lock_safe();
    let result = edit_config(&state, |cfg| {
        if let Some(arr) = cfg.get_mut("allowedWorkspaces").and_then(Value::as_array_mut) {
            arr.retain(|v| v.as_str() != Some(path.as_str()));
        }
    });
    if let Err(err) = result { return ActionResult { ok: false, message: None, error: Some(err) }; }
    emit_state(&app, &state);
    ActionResult { ok: true, message: Some("Папка удалена".into()), error: None }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairInput {
    #[serde(alias = "relay")]
    relay_url: String,
    code: String,
    #[serde(default, alias = "name")]
    host_name: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct QrPairingStartInput {
    #[serde(alias = "relayUrl")]
    relay: String,
    #[serde(default, alias = "hostName")]
    name: Option<String>,
}

#[tauri::command]
fn host_pair(app: AppHandle, state: State<'_, AppState>, input: PairInput) -> ActionResult {
    let _change = state.changes.lock_safe();
    *state.qr_pairing.lock_safe() = None;
    let Some(bin) = find_daemon_binary() else {
        return ActionResult { ok: false, message: None, error: Some("Не найден бинарник osnova-deck-host".into()) };
    };
    if let Err(err) = stop_daemon(&state) {
        return ActionResult { ok: false, message: None, error: Some(err) };
    }
    let mut cmd = Command::new(bin);
    cmd.env("OSNOVA_DECK_HOME", &state.home);
    cmd.args(["pair", input.code.trim(), "--relay", input.relay_url.trim()]);
    if let Some(name) = input.host_name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        cmd.args(["--name", name]);
    }
    match cmd.output() {
        Ok(out) if out.status.success() => {
            ensure_daemon(&state);
            emit_state(&app, &state);
            ActionResult { ok: true, message: Some("Компьютер привязан".into()), error: None }
        }
        Ok(out) => {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
            ActionResult { ok: false, message: None, error: Some(if err.is_empty() { "Ошибка привязки".into() } else { err }) }
        }
        Err(err) => ActionResult { ok: false, message: None, error: Some(err.to_string()) },
    }
}

#[tauri::command]
fn host_rescan(app: AppHandle, state: State<'_, AppState>) -> ActionResult {
    let _change = state.changes.lock_safe();
    let Some(bin) = find_daemon_binary() else {
        return ActionResult { ok: false, message: None, error: Some("Не найден бинарник osnova-deck-host".into()) };
    };
    if let Err(err) = stop_daemon(&state) {
        return ActionResult { ok: false, message: None, error: Some(err) };
    }
    let scan = Command::new(bin)
        .env("OSNOVA_DECK_HOME", &state.home)
        .arg("rescan")
        .output();
    ensure_daemon(&state);
    match scan {
        Ok(out) if out.status.success() => (),
        Ok(out) => return ActionResult { ok: false, message: None, error: Some(String::from_utf8_lossy(&out.stderr).into_owned()) },
        Err(e) => return ActionResult { ok: false, message: None, error: Some(e.to_string()) },
    }
    emit_state(&app, &state);
    ActionResult { ok: true, message: Some("Сканирование завершено".into()), error: None }
}

#[tauri::command]
async fn host_access_get(state: State<'_, AppState>) -> Result<Value, String> {
    let (relay, host_id, token) = match read_host_auth(&state.home) {
        Ok(v) => v,
        Err(e) => return Ok(json!({ "ok": false, "error": e })),
    };
    let resp = state
        .http
        .get(format!("{relay}/v1/host/access"))
        .bearer_auth(&token)
        .header(HOST_ID_HEADER, &host_id)
        .send()
        .await;
    match resp {
        Ok(r) => {
            let status = r.status().as_u16();
            let body: Value = r.json().await.unwrap_or_else(|_| json!({}));
            if (200..300).contains(&status) {
                Ok(json!({ "ok": true, "access": body.get("access").cloned().unwrap_or(Value::Null) }))
            } else {
                Ok(json!({ "ok": false, "error": friendly_relay_error(status, &body) }))
            }
        }
        Err(_) => Ok(json!({ "ok": false, "error": "Не удалось связаться с Relay-сервером" })),
    }
}

#[tauri::command]
async fn host_access_set_multi_user(state: State<'_, AppState>, enabled: bool) -> Result<Value, String> {
    let (relay, host_id, token) = match read_host_auth(&state.home) {
        Ok(v) => v,
        Err(e) => return Ok(json!({ "ok": false, "error": e })),
    };
    let resp = state
        .http
        .patch(format!("{relay}/v1/host/access"))
        .bearer_auth(&token)
        .header(HOST_ID_HEADER, &host_id)
        .json(&json!({ "multiUser": enabled }))
        .send()
        .await;
    match resp {
        Ok(r) => {
            let status = r.status().as_u16();
            let body: Value = r.json().await.unwrap_or_else(|_| json!({}));
            if (200..300).contains(&status) {
                Ok(json!({ "ok": true, "access": body.get("access").cloned().unwrap_or(Value::Null) }))
            } else {
                Ok(json!({ "ok": false, "error": friendly_relay_error(status, &body) }))
            }
        }
        Err(_) => Ok(json!({ "ok": false, "error": "Не удалось связаться с Relay-сервером" })),
    }
}

#[tauri::command]
async fn host_access_remove_member(state: State<'_, AppState>, user_id: String) -> Result<Value, String> {
    let clean = user_id.trim();
    if clean.is_empty() {
        return Ok(json!({ "ok": false, "error": "Некорректный идентификатор пользователя" }));
    }
    let (relay, host_id, token) = match read_host_auth(&state.home) {
        Ok(v) => v,
        Err(e) => return Ok(json!({ "ok": false, "error": e })),
    };
    let encoded_user = utf8_percent_encode(clean, NON_ALPHANUMERIC).to_string();
    let resp = state
        .http
        .delete(format!("{relay}/v1/host/access/members/{encoded_user}"))
        .bearer_auth(&token)
        .header(HOST_ID_HEADER, &host_id)
        .send()
        .await;
    match resp {
        Ok(r) => {
            let status = r.status().as_u16();
            let body: Value = r.json().await.unwrap_or_else(|_| json!({}));
            if (200..300).contains(&status) {
                Ok(json!({ "ok": true, "access": body.get("access").cloned().unwrap_or(Value::Null) }))
            } else {
                Ok(json!({ "ok": false, "error": friendly_relay_error(status, &body) }))
            }
        }
        Err(_) => Ok(json!({ "ok": false, "error": "Не удалось связаться с Relay-сервером" })),
    }
}

#[tauri::command]
async fn host_connect_code_create(state: State<'_, AppState>) -> Result<Value, String> {
    let (relay, host_id, token) = match read_host_auth(&state.home) {
        Ok(v) => v,
        Err(e) => return Ok(json!({ "ok": false, "error": e })),
    };
    let resp = state
        .http
        .post(format!("{relay}/v1/host/connect-code"))
        .bearer_auth(&token)
        .header(HOST_ID_HEADER, &host_id)
        .json(&json!({}))
        .send()
        .await;
    match resp {
        Ok(r) => {
            let status = r.status().as_u16();
            let body: Value = r.json().await.unwrap_or_else(|_| json!({}));
            if (200..300).contains(&status) {
                Ok(json!({ "ok": true, "connect": body }))
            } else {
                Ok(json!({ "ok": false, "error": friendly_relay_error(status, &body) }))
            }
        }
        Err(_) => Ok(json!({ "ok": false, "error": "Не удалось связаться с Relay-сервером" })),
    }
}

#[tauri::command]
async fn host_qr_pairing_start(state: State<'_, AppState>, input: QrPairingStartInput) -> Result<Value, String> {
    let relay = match normalize_relay_url(&input.relay) {
        Ok(v) => v,
        Err(e) => return Ok(json!({ "ok": false, "error": e })),
    };
    let host_name = input
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(80).collect::<String>())
        .unwrap_or_else(machine_name);
    let resp = state
        .http
        .post(format!("{relay}/v1/pairing/host-sessions"))
        .json(&json!({
            "host": {
                "name": host_name,
                "platform": format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH),
                "version": env!("CARGO_PKG_VERSION"),
                "agents": [],
            }
        }))
        .send()
        .await;
    match resp {
        Ok(r) => {
            let status = r.status().as_u16();
            let body: Value = r.json().await.unwrap_or_else(|_| json!({}));
            if !(200..300).contains(&status) {
                return Ok(json!({ "ok": false, "error": friendly_relay_error(status, &body) }));
            }
            let session_id = body.get("sessionId").and_then(Value::as_str).unwrap_or("").to_string();
            let code = body.get("code").and_then(Value::as_str).unwrap_or("").to_string();
            let poll_secret = body.get("pollSecret").and_then(Value::as_str).unwrap_or("").to_string();
            let expires_at = body.get("expiresAt").and_then(Value::as_str).unwrap_or("").to_string();
            let connect_url = body.get("connectUrl").and_then(Value::as_str).unwrap_or("").to_string();
            let deep_link = body.get("deepLink").and_then(Value::as_str).unwrap_or("").to_string();
            if session_id.is_empty() || code.is_empty() || poll_secret.is_empty() || connect_url.is_empty() {
                return Ok(json!({ "ok": false, "error": "Relay вернул некорректные данные QR-сессии" }));
            }
            *state.qr_pairing.lock_safe() = Some(PendingQrPairing {
                relay: relay.clone(),
                host_name: host_name.clone(),
                session_id: session_id.clone(),
                poll_secret,
            });
            Ok(json!({
                "ok": true,
                "session": {
                    "sessionId": session_id,
                    "code": code,
                    "expiresAt": expires_at,
                    "connectUrl": connect_url,
                    "deepLink": deep_link,
                    "relay": relay,
                    "hostName": host_name,
                }
            }))
        }
        Err(_) => Ok(json!({ "ok": false, "error": "Не удалось связаться с Relay-сервером" })),
    }
}

#[tauri::command]
async fn host_qr_pairing_poll(app: AppHandle, state: State<'_, AppState>) -> Result<Value, String> {
    let pending = state.qr_pairing.lock_safe().clone();
    let Some(active) = pending else {
        return Ok(json!({ "ok": true, "status": "expired" }));
    };
    let encoded_sid = utf8_percent_encode(&active.session_id, NON_ALPHANUMERIC).to_string();
    let resp = state
        .http
        .post(format!("{}/v1/pairing/host-sessions/{encoded_sid}/poll", active.relay))
        .json(&json!({ "pollSecret": active.poll_secret }))
        .send()
        .await;
    match resp {
        Ok(r) => {
            let status = r.status().as_u16();
            if status == 404 || status == 410 {
                *state.qr_pairing.lock_safe() = None;
                return Ok(json!({ "ok": true, "status": "expired" }));
            }
            let body: Value = r.json().await.unwrap_or_else(|_| json!({}));
            if !(200..300).contains(&status) {
                return Ok(json!({ "ok": false, "error": friendly_relay_error(status, &body) }));
            }
            match body.get("status").and_then(Value::as_str) {
                Some("expired") => {
                    *state.qr_pairing.lock_safe() = None;
                    Ok(json!({ "ok": true, "status": "expired" }))
                }
                Some("pending") => Ok(json!({ "ok": true, "status": "pending" })),
                Some("approved") => {
                    let host_id = body.get("hostId").and_then(Value::as_str).unwrap_or("");
                    let host_token = body.get("hostToken").and_then(Value::as_str).unwrap_or("");
                    if host_id.is_empty() || host_token.is_empty() {
                        *state.qr_pairing.lock_safe() = None;
                        return Ok(json!({ "ok": false, "error": "Relay вернул некорректные учётные данные хоста" }));
                    }
                    let cfg = json!({
                        "relayUrl": active.relay,
                        "hostId": host_id,
                        "hostToken": host_token,
                        "hostName": active.host_name,
                        "version": env!("CARGO_PKG_VERSION"),
                        "allowedWorkspaces": default_workspaces(),
                        "agents": [],
                        "pairedAt": now_iso_utc(),
                    });
                    {
                        let _change = state.changes.lock_safe();
                        let _ = stop_daemon(&state);
                        if let Err(err) = write_config(&state.home, &cfg) {
                            return Ok(json!({ "ok": false, "error": err }));
                        }
                        *state.qr_pairing.lock_safe() = None;
                        ensure_daemon(&state);
                    }
                    emit_state(&app, &state);
                    let owner_name = body
                        .get("owner")
                        .and_then(|o| o.get("displayName"))
                        .and_then(Value::as_str);
                    Ok(json!({ "ok": true, "status": "approved", "ownerName": owner_name }))
                }
                _ => Ok(json!({ "ok": false, "error": "Неожиданный ответ Relay" })),
            }
        }
        Err(_) => Ok(json!({ "ok": false, "error": "Не удалось связаться с Relay-сервером" })),
    }
}

#[tauri::command]
fn host_qr_pairing_cancel(state: State<'_, AppState>) -> ActionResult {
    *state.qr_pairing.lock_safe() = None;
    ActionResult { ok: true, message: None, error: None }
}

#[tauri::command]
fn app_open_external(url: String) -> ActionResult {
    let result = desktop_url::open(&url);
    ActionResult { ok: result.is_ok(), message: None, error: result.err() }
}

#[tauri::command]
fn host_unpair(app: AppHandle, state: State<'_, AppState>) -> ActionResult {
    let _change = state.changes.lock_safe();
    *state.qr_pairing.lock_safe() = None;
    if let Err(err) = stop_daemon(&state) {
        return ActionResult { ok: false, message: None, error: Some(err) };
    }
    let _ = fs::remove_file(state.home.join("config.json"));
    emit_state(&app, &state);
    ActionResult { ok: true, message: Some("Компьютер отвязан".into()), error: None }
}

#[tauri::command]
fn settings_update(app: AppHandle, state: State<'_, AppState>, settings: DesktopPrefs) -> ActionResult {
    if let Err(err) = save_prefs(&state.home, &settings) {
        return ActionResult { ok: false, message: None, error: Some(err) };
    }
    *state.prefs.lock_safe() = settings;
    emit_state(&app, &state);
    ActionResult { ok: true, message: Some("Настройки обновлены".into()), error: None }
}

#[tauri::command]
fn logs_open_folder(state: State<'_, AppState>) -> ActionResult {
    let _ = fs::create_dir_all(&state.home);
    #[cfg(target_os = "macos")]
    let _ = Command::new("open").arg(&state.home).spawn();
    #[cfg(target_os = "linux")]
    let _ = Command::new("xdg-open").arg(&state.home).spawn();
    #[cfg(target_os = "windows")]
    let _ = Command::new("explorer").arg(&state.home).spawn();
    ActionResult { ok: true, message: None, error: None }
}

#[tauri::command]
fn app_quit(app: AppHandle, state: State<'_, AppState>) {
    let _change = state.changes.lock_safe();
    let _ = stop_daemon(&state);
    app.exit(0);
}

fn show_main(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn main() {
    let home = osnova_deck_home();
    let initial_prefs = load_prefs(&home);
    let app_state = AppState {
        changes: Mutex::default(),
        monitor: Mutex::default(),
        home,
        prefs: Mutex::new(initial_prefs),
        busy: Mutex::new(None),
        last_error: Mutex::new(None),
        daemon: Mutex::new(None),
        qr_pairing: Mutex::new(None),
        http: make_http_client(),
    };

    tauri::Builder::default()
        .manage(app_state)
        .invoke_handler(tauri::generate_handler![
            state_get,
            host_pair,
            host_rescan,
            host_rename,
            workspace_remove,
            host_unpair,
            host_access_get,
            host_access_set_multi_user,
            host_access_remove_member,
            host_connect_code_create,
            host_qr_pairing_start,
            host_qr_pairing_poll,
            host_qr_pairing_cancel,
            settings_update,
            logs_open_folder,
            app_open_external,
            app_quit,
        ])
        .setup(|app| {
            let state = app.state::<AppState>();
            ensure_daemon(&state);
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let mut previous = Value::Null;
                loop {
                    std::thread::sleep(std::time::Duration::from_secs(2));
                    let current = build_state_json(&handle.state::<AppState>());
                    if current != previous {
                        let _ = handle.emit("state", &current);
                        previous = current;
                    }
                }
            });
            let open_item = MenuItem::with_id(app, "open", "Открыть OSnova-deck Host", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Выйти", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open_item, &quit_item])?;

            let mut builder = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("OSnova-deck Host")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => show_main(app),
                    "quit" => {
                        let state = app.state::<AppState>();
                        let _change = state.changes.lock_safe();
                        let _ = stop_daemon(&state);
                        app.exit(0);
                    }
                    _ => {}
                });
            if let Some(icon) = app.default_window_icon().cloned() {
                builder = builder.icon(icon);
            }
            let _ = builder.build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let state = window.state::<AppState>();
                if state.prefs.lock_safe().minimize_to_tray {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running OSnova-deck Host (Tauri)");
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    #[test]
    fn config_edit_waits_for_the_owned_child() {
        let home = tempfile::tempdir().unwrap();
        write_config(&home.path().to_owned(), &json!({"hostName":"old","extra":42})).unwrap();
        let child = Command::new("sleep").arg("30").spawn().unwrap();
        let state = AppState {
            home: home.path().to_owned(), prefs: Mutex::default(), busy: Mutex::default(),
            changes: Mutex::default(), last_error: Mutex::default(), monitor: Mutex::default(),
            daemon: Mutex::new(Some(child)),
            qr_pairing: Mutex::new(None),
            http: make_http_client(),
        };
        edit_config(&state, |cfg| {
            assert!(state.daemon.lock().unwrap().is_none());
            cfg["hostName"] = json!("new");
        }).unwrap();
        stop_daemon(&state).unwrap();
        assert_eq!(read_config(&state.home).unwrap(), json!({"hostName":"new","extra":42}));
    }

    #[test]
    fn tunnel_follows_handshake_and_reconnect() {
        let mut monitor = Monitor::default();
        assert!(!monitor.online);
        monitor.record("Relay tunnel online (hostId=test)".into());
        assert!(monitor.online);
        monitor.record("Reconnecting in 1s...".into());
        assert!(!monitor.online);
        for i in 0..210 { monitor.record(i.to_string()); }
        assert_eq!(monitor.logs.len(), 200);
        assert_eq!(monitor.logs.front().unwrap(), "10");
    }

    #[test]
    fn validates_relay_url_and_accepts_pair_input_aliases() {
        assert_eq!(normalize_relay_url("https://relay.example.com:8444/").unwrap(), "https://relay.example.com:8444");
        assert_eq!(normalize_relay_url("http://127.0.0.1:8787").unwrap(), "http://127.0.0.1:8787");
        assert!(normalize_relay_url("http://relay.example.com").is_err());
        assert!(normalize_relay_url("ftp://relay.example.com").is_err());

        let from_renderer: PairInput = serde_json::from_str(r#"{"relay":"https://r.example","code":"ABCD-1234","name":"My Mac"}"#).unwrap();
        assert_eq!(from_renderer.relay_url, "https://r.example");
        assert_eq!(from_renderer.host_name.as_deref(), Some("My Mac"));
    }
}
