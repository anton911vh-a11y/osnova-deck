use anyhow::{Context, Result};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn epoch_ms_to_iso(ms: u64) -> String {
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

pub fn now_iso() -> String {
    epoch_ms_to_iso(now_ms())
}

pub fn random_id(prefix: &str) -> String {
    let mut bytes = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut bytes);
    format!("{prefix}_{}", hex::encode(bytes))
}

pub fn random_token() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    hex::encode(bytes)
}

pub fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    hex::encode(hasher.finalize())
}

pub fn hash_password(password: &str, salt: &str) -> String {
    let params = scrypt::Params::new(14, 8, 1, 32).expect("valid scrypt params");
    let mut out = [0u8; 32];
    scrypt::scrypt(password.as_bytes(), salt.as_bytes(), &params, &mut out)
        .expect("scrypt derivation");
    format!("scrypt${}", hex::encode(out))
}

pub fn verify_password(password: &str, salt: &str, stored_hash: &str) -> bool {
    let candidate = if stored_hash.starts_with("scrypt$") {
        hash_password(password, salt)
    } else {
        sha256_hex(&format!("{salt}:{password}"))
    };
    constant_time_eq(&candidate, stored_hash)
}

pub fn constant_time_eq(a: &str, b: &str) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.bytes()
        .zip(b.bytes())
        .fold(0u8, |acc, (x, y)| acc | (x ^ y))
        == 0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserRecord {
    pub id: String,
    pub email: String,
    pub display_name: String,
    pub role: String,
    pub password_salt: String,
    pub password_hash: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserView {
    pub id: String,
    pub email: String,
    pub display_name: String,
    pub role: String,
    pub created_at: String,
}

impl From<&UserRecord> for UserView {
    fn from(u: &UserRecord) -> Self {
        Self {
            id: u.id.clone(),
            email: u.email.clone(),
            display_name: u.display_name.clone(),
            role: u.role.clone(),
            created_at: u.created_at.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRecord {
    pub id: String,
    pub user_id: String,
    pub access_hash: String,
    #[serde(default)]
    pub refresh_hash: Option<String>,
    pub expires_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingCodeRecord {
    pub code_hash: String,
    pub owner_id: String,
    pub expires_at_ms: u64,
    pub used: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostMemberRecord {
    pub user_id: String,
    pub email: String,
    pub display_name: String,
    pub role: String,
    pub added_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostConnectCodeRecord {
    pub code_hash: String,
    pub host_id: String,
    pub created_by: String,
    pub created_at: String,
    pub expires_at_ms: u64,
    pub revoked: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostRecord {
    pub id: String,
    pub owner_id: String,
    pub name: String,
    pub platform: String,
    pub version: String,
    pub token_hash: String,
    pub paired_at: String,
    #[serde(default)]
    pub agents: Vec<Value>,
    #[serde(default)]
    pub multi_user: bool,
    #[serde(default)]
    pub members: Vec<HostMemberRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomRecord {
    pub id: String,
    pub name: String,
    pub project_path: String,
    pub owner_id: String,
    pub host_id: String,
    pub members: Vec<Value>,
    pub invitations: Vec<Value>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuestMessageRequest {
    pub id: String,
    pub author_name: String,
    pub text: String,
    pub created_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuestLinkRecord {
    pub id: String,
    pub token_hash: String,
    pub owner_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub room_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    pub label: String,
    pub created_at_ms: u64,
    pub expires_at_ms: u64,
    pub revoked: bool,
    #[serde(default)]
    pub pending_requests: Vec<GuestMessageRequest>,
    #[serde(default)]
    pub shared_messages: Vec<Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct StoreData {
    #[serde(default)]
    pub users: Vec<UserRecord>,
    #[serde(default)]
    pub sessions: Vec<SessionRecord>,
    #[serde(default)]
    pub pairing_codes: Vec<PairingCodeRecord>,
    #[serde(default)]
    pub host_connect_codes: Vec<HostConnectCodeRecord>,
    #[serde(default)]
    pub hosts: Vec<HostRecord>,
    #[serde(default)]
    pub rooms: Vec<RoomRecord>,
    #[serde(default)]
    pub guest_links: Vec<GuestLinkRecord>,
}

pub struct Store {
    path: PathBuf,
    pub data: StoreData,
}

impl Store {
    pub fn open(dir: &Path) -> Result<Self> {
        fs::create_dir_all(dir)?;
        let path = dir.join("relay-state.json");
        let backup = path.with_extension("json.bak");
        let data = if path.exists() {
            let raw = fs::read_to_string(&path)
                .with_context(|| format!("Failed to read {}", path.display()))?;
            match serde_json::from_str(&raw) {
                Ok(parsed) => parsed,
                Err(primary_err) => {
                    let corrupt = path.with_extension(format!("json.corrupt-{}", now_ms()));
                    let _ = fs::rename(&path, &corrupt);
                    if backup.exists() {
                        let bak_raw = fs::read_to_string(&backup)
                            .with_context(|| format!("Failed to read backup {}", backup.display()))?;
                        let recovered: StoreData = serde_json::from_str(&bak_raw).with_context(|| {
                            format!(
                                "Relay store {} is corrupt ({primary_err}) and backup {} is also invalid",
                                corrupt.display(),
                                backup.display()
                            )
                        })?;
                        let store = Self { path, data: recovered };
                        store.save()?;
                        return Ok(store);
                    }
                    return Err(primary_err).with_context(|| {
                        format!(
                            "Relay store {} is corrupt and no backup is available",
                            corrupt.display()
                        )
                    });
                }
            }
        } else {
            StoreData::default()
        };
        Ok(Self { path, data })
    }

    pub fn save(&self) -> Result<()> {
        let tmp = self.path.with_extension(format!("json.{}", random_id("tmp")));
        let backup = self.path.with_extension("json.bak");
        let json = serde_json::to_string_pretty(&self.data)?;
        write_private_synced(&tmp, json.as_bytes())?;
        if self.path.exists() {
            let _ = fs::copy(&self.path, &backup);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&backup, fs::Permissions::from_mode(0o600));
            }
        }
        let res = fs::rename(&tmp, &self.path);
        if res.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        res?;
        Ok(())
    }
}

/// Writes `bytes` to a new file that is private (0600) from the moment it is created and
/// flushed to disk, so secrets are never briefly world-readable and a crash right after the
/// following rename cannot leave an empty or truncated store.
fn write_private_synced(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}
