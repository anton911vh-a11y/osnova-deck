use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const CONTRACT_VERSION: u32 = 1;
pub const HOST_ID_HEADER: &str = "x-osnova-deck-host-id";
pub const VERSION_HEADER: &str = "x-osnova-deck-version";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentCapabilities {
    pub acp: bool,
    #[serde(rename = "webUi")]
    pub web_ui: bool,
    #[serde(rename = "remoteControl", skip_serializing_if = "Option::is_none")]
    pub remote_control: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chat: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exec: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentInfo {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub status: String,
    pub builtin: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(rename = "lastError", skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    pub capabilities: AgentCapabilities,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(rename = "allowedWorkspaces", skip_serializing_if = "Option::is_none")]
    pub allowed_workspaces: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HostInfo {
    pub name: String,
    pub platform: String,
    pub version: String,
    pub agents: Vec<AgentInfo>,
    #[serde(rename = "allowedWorkspaces")]
    pub allowed_workspaces: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PairingClaimRequest {
    pub code: String,
    pub host: PairingHostLite,
}

#[derive(Debug, Clone, Serialize)]
pub struct PairingHostLite {
    pub name: String,
    pub platform: String,
    pub version: String,
    pub agents: Vec<AgentInfo>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PairingClaimResponse {
    #[serde(rename = "hostId")]
    pub host_id: String,
    #[serde(rename = "hostToken")]
    pub host_token: String,
    #[serde(rename = "publicUrl")]
    pub public_url: String,
    pub owner: PairingOwner,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PairingOwner {
    pub id: String,
    #[serde(rename = "displayName")]
    pub display_name: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct HelloFrame {
    #[serde(rename = "type")]
    pub kind: &'static str,
    #[serde(rename = "hostId")]
    pub host_id: String,
    pub version: String,
    pub host: HostInfo,
}

#[derive(Debug, Clone, Serialize)]
pub struct PongFrame {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub t: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct CmdError {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct CmdResultFrame {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub id: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payload: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<CmdError>,
}

impl CmdResultFrame {
    pub fn ok(id: String, payload: Value) -> Self {
        Self {
            kind: "cmd.result",
            id,
            ok: true,
            payload: Some(payload),
            error: None,
        }
    }

    pub fn err(id: String, code: &str, message: impl Into<String>) -> Self {
        Self {
            kind: "cmd.result",
            id,
            ok: false,
            payload: None,
            error: Some(CmdError {
                code: code.to_string(),
                message: message.into(),
            }),
        }
    }
}

pub fn ui_mount_for(host_id: &str) -> String {
    format!("/ui/{host_id}/")
}

pub fn now_iso_utc_approx() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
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
    // Howard Hinnant civil-from-days algorithm (UTC Gregorian calendar).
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_valid_iso_8601_utc_timestamp() {
        let iso = now_iso_utc_approx();
        assert_eq!(iso.len(), 24, "unexpected timestamp format: {iso}");
        assert!(iso.ends_with('Z'));
        assert_eq!(&iso[4..5], "-");
        assert_eq!(&iso[7..8], "-");
        assert_eq!(&iso[10..11], "T");
        assert_eq!(&iso[13..14], ":");
        assert_eq!(&iso[16..17], ":");
        assert_eq!(&iso[19..20], ".");
    }
}
