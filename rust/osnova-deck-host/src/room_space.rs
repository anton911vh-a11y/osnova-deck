use serde_json::{json, Value};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use unicode_normalization::UnicodeNormalization;

const TTL_LOCK_MS: u64 = 300_000;
const MAX_MESSAGE_TEXT: usize = 16_000;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn is_valid_room_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn is_valid_task_id(id: &str) -> bool {
    id.starts_with("rtask-") && id.len() == 12 && id[6..].bytes().all(|b| b.is_ascii_digit())
}

pub fn is_safe_name(name: &str) -> bool {
    if name.is_empty() || name.chars().count() > 128 || name == "." || name == ".." {
        return false;
    }
    // Match the Node safeName NFC check: reject names that are not already in NFC
    // normalization form (avoids canonically-equivalent lookalike/collision names).
    if name.nfc().collect::<String>() != name {
        return false;
    }
    let mut chars = name.chars();
    // Match the Node safeName rule: the first character must be a letter/number,
    // not a dot/underscore (which would hide the file or collide with _history/_drafts).
    match chars.next() {
        Some(first) if first.is_alphanumeric() => {}
        _ => return false,
    }
    if name.ends_with('.') || name.ends_with(' ') {
        return false;
    }
    let stem = name.split('.').next().unwrap_or(name).to_ascii_uppercase();
    if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "COM1" | "COM2" | "COM3" | "COM4" | "COM5" | "COM6" | "COM7" | "COM8" | "COM9" | "LPT1" | "LPT2" | "LPT3" | "LPT4" | "LPT5" | "LPT6" | "LPT7" | "LPT8" | "LPT9") {
        return false;
    }
    chars.all(|c| c.is_alphanumeric() || c == '.' || c == '_' || c == '-' || c == ' ')
}

fn write_json_atomic(path: &Path, value: &Value) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension(format!("tmp.{}.{}", std::process::id(), now_ms()));
    let data = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    fs::write(&tmp, data).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| e.to_string())?;
    Ok(())
}

fn read_json(path: &Path) -> Option<Value> {
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

pub struct RoomSpace {
    root: PathBuf,
    room_id: String,
}

fn manifest_policy() -> Value {
    json!({
        "reviewMode": "off",
        "allowSameHarnessReview": false,
        "allowOwnerConflictOverride": false,
        "requireSecondOwnerForConflictOverride": true
    })
}

fn manifest_features() -> Value {
    json!({
        "review": false,
        "knowledgeVersions": false,
        "dependencies": false,
        "writeScopes": false,
        "artifacts": false,
        "capabilityAuth": false
    })
}

fn manifest_limits() -> Value {
    json!({
        "maxKnowledgeChars": 512000,
        "maxKnowledgeBytes": 2097152,
        "maxTaskPromptChars": 512000,
        "maxReviewPromptChars": 120000,
        "maxReviewPackageBytes": 196608,
        "maxBundleBytes": 196608,
        "maxArtifactParts": 4,
        "maxRawBytes": 131072,
        "maxReportBytes": 65536,
        "maxLogBytes": 131072,
        "maxDiffBytes": 131072,
        "maxArtifactBytes": 262144,
        "maxReviewOutputChars": 24000,
        "maxSummaryChars": 8000,
        "maxLogChars": 20000,
        "maxAcceptanceCriteria": 20,
        "maxRounds": 2,
        "maxSubtaskCount": 32
    })
}

fn legacy_manifest(room_id: &str) -> Value {
    json!({
        "schemaVersion": 1, "protocolMin": 1, "roomId": room_id, "version": 0,
        "createdAt": 0, "updatedAt": 0,
        "policy": manifest_policy(), "features": manifest_features(), "limits": manifest_limits()
    })
}

impl RoomSpace {
    pub fn open(home: &Path, room_id: &str) -> Result<Self, (&'static str, String)> {
        if !is_valid_room_id(room_id) {
            return Err(("bad-request", "Invalid roomId".to_string()));
        }
        Ok(Self {
            root: home.join("shared").join("rooms").join(room_id),
            room_id: room_id.to_string(),
        })
    }

    fn ensure(&self) -> Result<(), String> {
        for sub in ["knowledge/_drafts", "tasks", "locks", "agents", "events", "messages"] {
            fs::create_dir_all(self.root.join(sub)).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    fn get_manifest(&self) -> Result<Value, (&'static str, String)> {
        let stored = read_json(&self.root.join("manifest.json"));
        match stored {
            Some(m) if m.get("version").and_then(Value::as_u64).is_some() => {
                Ok(json!({ "manifest": m, "exists": true }))
            }
            _ => Ok(json!({ "manifest": legacy_manifest(&self.room_id), "exists": false })),
        }
    }

    fn set_manifest(&self, payload: &Value) -> Result<Value, (&'static str, String)> {
        let current = self.get_manifest()?;
        let mut base = current["manifest"].clone();
        let expected = payload.get("expectedVersion").and_then(Value::as_u64)
            .ok_or(("bad-request", "expectedVersion is required".to_string()))?;
        if expected != base.get("version").and_then(Value::as_u64).unwrap_or(0) {
            return Err(("conflict", "manifest version conflict".to_string()));
        }
        let empty = json!({});
        let patch = payload.get("manifestPatch").or_else(|| payload.get("patch")).unwrap_or(&empty);
        let patch_obj = patch.as_object().ok_or(("bad-request", "manifestPatch must be an object".to_string()))?;
        for section in patch_obj.keys() {
            if !["policy", "features", "limits"].contains(&section.as_str()) {
                return Err(("bad-request", format!("Unknown manifest section: {section}")));
            }
        }
        if let Some(policy_patch) = patch_obj.get("policy") {
            let obj = policy_patch.as_object().ok_or(("bad-request", "policy must be an object".to_string()))?;
            for (key, value) in obj {
                match key.as_str() {
                    "reviewMode" => {
                        if !["off", "advisory", "required"].contains(&value.as_str().unwrap_or("")) {
                            return Err(("bad-request", "Invalid reviewMode".to_string()));
                        }
                    }
                    "allowSameHarnessReview" | "allowOwnerConflictOverride" | "requireSecondOwnerForConflictOverride" => {
                        if !value.is_boolean() { return Err(("bad-request", format!("Invalid policy field: {key}"))); }
                    }
                    _ => return Err(("bad-request", format!("Unknown policy field: {key}"))),
                }
            }
            for (key, value) in obj { base["policy"][key] = value.clone(); }
        }
        if let Some(features_patch) = patch_obj.get("features") {
            let obj = features_patch.as_object().ok_or(("bad-request", "features must be an object".to_string()))?;
            for (key, value) in obj {
                if !manifest_features().get(key).is_some() { return Err(("bad-request", format!("Unknown feature: {key}"))); }
                if !value.is_boolean() { return Err(("bad-request", format!("Invalid feature: {key}"))); }
                if value.as_bool() == Some(true) {
                    // Only features implemented by this host may be enabled (currently none).
                    return Err(("conflict", format!("Host does not support feature: {key}")));
                }
            }
            for (key, value) in obj { base["features"][key] = value.clone(); }
        }
        if let Some(limits_patch) = patch_obj.get("limits") {
            let obj = limits_patch.as_object().ok_or(("bad-request", "limits must be an object".to_string()))?;
            for (key, value) in obj {
                if manifest_limits().get(key).is_none() { return Err(("bad-request", format!("Unknown limit: {key}"))); }
                if value.as_u64().map(|n| n >= 1) != Some(true) { return Err(("bad-request", format!("Invalid limit: {key}"))); }
            }
            for (key, value) in obj { base["limits"][key] = value.clone(); }
            let rounds = base["limits"]["maxRounds"].as_u64().unwrap_or(0);
            if !(1..=5).contains(&rounds) { return Err(("bad-request", "maxRounds must be between 1 and 5".to_string())); }
        }
        if base["policy"]["reviewMode"].as_str().unwrap_or("off") != "off" && base["features"]["review"].as_bool() != Some(true) {
            return Err(("conflict", "reviewMode requires the review feature".to_string()));
        }
        if current["exists"].as_bool() != Some(true) {
            base["schemaVersion"] = json!(2);
            base["protocolMin"] = json!(2);
            base["roomId"] = json!(self.room_id);
            base["createdAt"] = json!(now_ms());
        }
        let next_version = base.get("version").and_then(Value::as_u64).unwrap_or(0) + 1;
        base["version"] = json!(next_version);
        base["updatedAt"] = json!(now_ms());
        write_json_atomic(&self.root.join("manifest.json"), &base).map_err(|e| ("internal", e))?;
        let actor = payload.get("actorId").and_then(Value::as_str).unwrap_or("system");
        self.append_event("policy.updated", actor, None, json!({
            "version": next_version, "policy": base["policy"], "features": base["features"], "limits": base["limits"]
        }));
        Ok(json!({ "manifest": base }))
    }

    fn queue_path(&self) -> PathBuf {
        self.root.join("tasks").join("queue.jsonl")
    }

    /// Mirror Node upsertQueue: update the matching queue.jsonl row or append a new one.
    fn upsert_queue(&self, task: &Value) {
        let Some(id) = task.get("id").and_then(Value::as_str) else { return; };
        let path = self.queue_path();
        let mut rows: Vec<Value> = fs::read_to_string(&path)
            .unwrap_or_default()
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .collect();
        if let Some(pos) = rows.iter().position(|row| row.get("id").and_then(Value::as_str) == Some(id)) {
            rows[pos] = task.clone();
        } else {
            rows.push(task.clone());
        }
        let mut body = rows.iter().map(Value::to_string).collect::<Vec<_>>().join("\n");
        if !body.is_empty() { body.push('\n'); }
        let tmp = path.with_extension(format!("jsonl.tmp.{}", now_ms()));
        if fs::write(&tmp, body).is_ok() {
            let _ = fs::rename(&tmp, &path);
        }
    }

    fn append_event(&self, event_type: &str, agent: &str, task_id: Option<&str>, payload: Value) {
        let line = json!({
            "ts": now_ms(),
            "type": event_type,
            "agent": agent,
            "taskId": task_id,
            "payload": payload,
        });
        let path = self.root.join("events").join("events.jsonl");
        if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(path) {
            let _ = writeln!(f, "{line}");
        }
    }

    pub fn acquire_lock(&self, resource: &str, holder: &str) -> Result<bool, String> {
        self.ensure()?;
        let lock_dir = self.root.join("locks").join(format!("{resource}.lock"));
        let try_create = || -> bool {
            if fs::create_dir(&lock_dir).is_ok() {
                let info = json!({ "holder": holder, "ts": now_ms(), "ttl": TTL_LOCK_MS });
                let _ = fs::write(lock_dir.join("info"), info.to_string());
                true
            } else {
                false
            }
        };
        if try_create() {
            return Ok(true);
        }
        if let Some(info) = read_json(&lock_dir.join("info")) {
            let ts = info.get("ts").and_then(Value::as_u64).unwrap_or(now_ms());
            let ttl = info.get("ttl").and_then(Value::as_u64).unwrap_or(TTL_LOCK_MS);
            if now_ms().saturating_sub(ts) > ttl {
                let _ = fs::remove_dir_all(&lock_dir);
                return Ok(try_create());
            }
        }
        Ok(false)
    }

    pub fn release_lock(&self, resource: &str) {
        let lock_dir = self.root.join("locks").join(format!("{resource}.lock"));
        let _ = fs::remove_dir_all(lock_dir);
    }

    pub fn dispatch(&self, cmd: &str, payload: &Value) -> Result<Value, (&'static str, String)> {
        self.ensure().map_err(|e| ("internal", e))?;
        match cmd {
            "rooms.agents.list" => {
                let reg = read_json(&self.root.join("agents/registry.json"));
                let agents = reg
                    .as_ref()
                    .and_then(|v| v.get("agents"))
                    .cloned()
                    .unwrap_or_else(|| json!([]));
                Ok(json!({ "agents": agents }))
            }
            "rooms.agents.sync" => {
                let incoming = payload
                    .get("agents")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let mut reg = read_json(&self.root.join("agents/registry.json"))
                    .unwrap_or_else(|| json!({ "agents": [], "team": { "mode": "manual", "leader": null, "subordinates": [], "experts": {} } }));
                reg["agents"] = Value::Array(incoming.clone());
                write_json_atomic(&self.root.join("agents/registry.json"), &reg)
                    .map_err(|e| ("internal", e))?;
                Ok(json!({ "agents": incoming }))
            }
            "rooms.team.get" => {
                let reg = read_json(&self.root.join("agents/registry.json"));
                Ok(reg
                    .and_then(|v| v.get("team").cloned())
                    .unwrap_or_else(|| json!({ "mode": "manual", "leader": null, "subordinates": [], "experts": {} })))
            }
            "rooms.team.set" => {
                let team = payload
                    .get("team")
                    .cloned()
                    .unwrap_or_else(|| json!({ "mode": "manual", "leader": null, "subordinates": [], "experts": {} }));
                let mut reg = read_json(&self.root.join("agents/registry.json"))
                    .unwrap_or_else(|| json!({ "agents": [], "team": {} }));
                reg["team"] = team.clone();
                write_json_atomic(&self.root.join("agents/registry.json"), &reg)
                    .map_err(|e| ("internal", e))?;
                self.append_event("team.assigned", "system", None, json!({}));
                Ok(team)
            }
            "rooms.tasks.list" => Ok(json!({ "tasks": self.list_tasks() })),
            "rooms.tasks.get" => {
                let id = payload
                    .get("taskId")
                    .and_then(Value::as_str)
                    .filter(|s| is_valid_task_id(s))
                    .ok_or(("bad-request", "Invalid taskId".to_string()))?;
                let task = read_json(&self.root.join("tasks").join(format!("{id}.json")))
                    .ok_or(("not-found", "Task not found".to_string()))?;
                Ok(task)
            }
            "rooms.tasks.create" => {
                let title = payload
                    .get("title")
                    .or_else(|| payload.get("prompt"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or(("bad-request", "Missing task title".to_string()))?;
                let prompt = payload
                    .get("prompt")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or(title);
                let assignee = payload.get("assignee").and_then(Value::as_str).map(str::to_string);
                let model = payload.get("model").and_then(Value::as_str).map(str::to_string);
                let max_attempts = payload
                    .get("maxAttempts")
                    .and_then(Value::as_u64)
                    .unwrap_or(3)
                    .clamp(1, 20);
                let id = self.next_task_id();
                let mut task = json!({
                    "id": id,
                    "title": title,
                    "prompt": prompt,
                    "status": "open",
                    "attempts": 0,
                    "maxAttempts": max_attempts,
                    "createdAt": now_ms(),
                    "createdBy": payload.get("createdBy").and_then(Value::as_str).unwrap_or("system"),
                    "createdByName": payload.get("createdByName").and_then(Value::as_str).unwrap_or("System"),
                });
                if let Some(ref a) = assignee {
                    task["assignee"] = Value::String(a.clone());
                }
                if let Some(ref m) = model {
                    task["model"] = Value::String(m.clone());
                }
                if let Some(parent_id) = payload.get("parentId").and_then(Value::as_str) {
                    if !parent_id.is_empty() && !is_valid_task_id(parent_id) {
                        return Err(("bad-request", "Invalid parentId".to_string()));
                    }
                    if !parent_id.is_empty() {
                        task["parentId"] = Value::String(parent_id.to_string());
                    }
                }
                write_json_atomic(&self.root.join("tasks").join(format!("{id}.json")), &task)
                    .map_err(|e| ("internal", e))?;
                self.upsert_queue(&task);
                self.append_event("task.created", "system", Some(&id), json!({ "title": title }));
                Ok(json!({
                    "taskId": id,
                    "title": title,
                    "assignee": assignee,
                    "model": model,
                    "maxAttempts": max_attempts,
                    "task": task,
                }))
            }
            "rooms.tasks.claim" => {
                let id = payload
                    .get("taskId")
                    .and_then(Value::as_str)
                    .filter(|s| is_valid_task_id(s))
                    .ok_or(("bad-request", "Invalid taskId".to_string()))?;
                let holder = payload
                    .get("agentId")
                    .or_else(|| payload.get("agent"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("system");
                let mut locked = self.acquire_lock(&format!("task-{id}"), holder).map_err(|e| ("internal", e))?;
                if !locked {
                    let existing_holder = read_json(&self.root.join("locks").join(format!("task-{id}.lock")).join("info"))
                        .and_then(|info| info.get("holder").and_then(Value::as_str).map(str::to_string));
                    if existing_holder.as_deref() == Some(holder) {
                        locked = true;
                    }
                }
                if !locked {
                    return Ok(json!({ "ok": false, "taskId": id }));
                }
                let path = self.root.join("tasks").join(format!("{id}.json"));
                let mut task = read_json(&path).ok_or_else(|| {
                    self.release_lock(&format!("task-{id}"));
                    ("not-found", "Task not found".to_string())
                })?;
                let attempts = task.get("attempts").and_then(Value::as_u64).unwrap_or(0) + 1;
                task["status"] = json!("in_progress");
                task["assignee"] = json!(holder);
                task["attempts"] = json!(attempts);
                if let Some(name) = payload.get("assigneeName").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                    task["assigneeName"] = json!(name);
                }
                if task.get("startedAt").is_none() {
                    task["startedAt"] = json!(now_ms());
                }
                write_json_atomic(&path, &task).map_err(|e| ("internal", e))?;
                self.upsert_queue(&task);
                self.append_event("task.claimed", holder, Some(id), json!({ "attempts": attempts, "assignee": holder }));
                Ok(json!({ "ok": true, "taskId": id, "attempts": attempts, "status": "in_progress" }))
            }
            "rooms.tasks.finish" => {
                let id = payload
                    .get("taskId")
                    .and_then(Value::as_str)
                    .filter(|s| is_valid_task_id(s))
                    .ok_or(("bad-request", "Invalid taskId".to_string()))?;
                let outcome = payload.get("outcome").and_then(Value::as_str).unwrap_or("done");
                let status = match outcome {
                    "done" => "done",
                    "cancelled" => "cancelled",
                    _ => "error",
                };
                let path = self.root.join("tasks").join(format!("{id}.json"));
                let mut task = read_json(&path).ok_or(("not-found", "Task not found".to_string()))?;
                task["status"] = json!(status);
                task["outcome"] = json!(outcome);
                task["finishedAt"] = json!(now_ms());
                if let Some(artifact) = payload.get("artifact").and_then(Value::as_str) {
                    task["artifact"] = json!(artifact);
                }
                if let Some(summary) = payload.get("summary").and_then(Value::as_str) {
                    task["summary"] = json!(summary);
                }
                if let Some(name) = payload.get("assigneeName").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                    task["assigneeName"] = json!(name);
                }
                write_json_atomic(&path, &task).map_err(|e| ("internal", e))?;
                self.upsert_queue(&task);
                self.release_lock(&format!("task-{id}"));
                self.append_event(if status == "cancelled" { "task.cancelled" } else { "task.done" }, "system", Some(id), json!({ "outcome": outcome }));
                Ok(json!({ "ok": true, "taskId": id, "status": status }))
            }
            "rooms.tasks.cancel" => {
                let id = payload
                    .get("taskId")
                    .and_then(Value::as_str)
                    .filter(|s| is_valid_task_id(s))
                    .ok_or(("bad-request", "Invalid taskId".to_string()))?;
                let summary = payload
                    .get("summary")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Задача отменена");
                let path = self.root.join("tasks").join(format!("{id}.json"));
                let mut task = read_json(&path).unwrap_or_else(|| json!({ "id": id }));
                task["status"] = json!("cancelled");
                task["outcome"] = json!("cancelled");
                task["finishedAt"] = json!(now_ms());
                task["summary"] = json!(summary);
                if let Some(name) = payload.get("assigneeName").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                    task["assigneeName"] = json!(name);
                }
                write_json_atomic(&path, &task).map_err(|e| ("internal", e))?;
                self.upsert_queue(&task);
                self.release_lock(&format!("task-{id}"));
                self.append_event("task.cancelled", "system", Some(id), json!({ "summary": summary }));
                Ok(json!({ "ok": true, "taskId": id, "status": "cancelled" }))
            }
            "rooms.knowledge.list" => Ok(json!({ "entries": self.list_knowledge() })),
            "rooms.knowledge.read" => {
                let filename = payload
                    .get("filename")
                    .and_then(Value::as_str)
                    .filter(|s| is_safe_name(s) && *s != "index.json")
                    .ok_or(("bad-request", "Invalid filename".to_string()))?;
                let path = self.root.join("knowledge").join(filename);
                let content = fs::read_to_string(&path).map_err(|_| ("not-found", "Document not found".to_string()))?;
                Ok(json!({
                    "filename": filename,
                    "path": format!("knowledge/{filename}"),
                    "source": "room",
                    "updatedAt": now_ms(),
                    "bytes": content.len(),
                    "content": content,
                }))
            }
            "rooms.knowledge.publish" => {
                let filename = payload
                    .get("filename")
                    .and_then(Value::as_str)
                    .filter(|s| is_safe_name(s) && *s != "index.json")
                    .ok_or(("bad-request", "Invalid filename".to_string()))?;
                let content = payload.get("content").and_then(Value::as_str).unwrap_or("");
                let source = payload
                    .get("source")
                    .and_then(Value::as_str)
                    .filter(|s| is_safe_name(s))
                    .unwrap_or("system");
                let path = self.root.join("knowledge").join(filename);
                fs::write(&path, content).map_err(|e| ("internal", e.to_string()))?;
                self.append_event("knowledge.published", source, None, json!({ "filename": filename }));
                Ok(json!({ "file": filename, "filename": filename, "source": source, "bytes": content.len() }))
            }
            "rooms.knowledge.delete" => {
                let filename = payload
                    .get("filename")
                    .and_then(Value::as_str)
                    .filter(|s| is_safe_name(s) && *s != "index.json")
                    .ok_or(("bad-request", "Invalid filename".to_string()))?;
                let _ = fs::remove_file(self.root.join("knowledge").join(filename));
                Ok(json!({ "ok": true, "file": filename }))
            }
            "rooms.messages.list" => {
                let limit = payload.get("limit").and_then(Value::as_u64).unwrap_or(100).clamp(1, 500) as usize;
                let messages = self.read_jsonl(&self.root.join("messages/messages.jsonl"), limit);
                Ok(json!({ "messages": messages }))
            }
            "rooms.messages.post" => {
                let text = payload
                    .get("text")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or(("bad-request", "Empty message".to_string()))?;
                let text: String = text.chars().take(MAX_MESSAGE_TEXT).collect();
                let msg = json!({
                    "id": format!("msg_{}", now_ms()),
                    "authorId": payload.get("authorId").and_then(Value::as_str).unwrap_or("system"),
                    "authorName": payload.get("authorName").and_then(Value::as_str).unwrap_or("System"),
                    "authorRole": payload.get("authorRole").and_then(Value::as_str),
                    "kind": payload.get("kind").and_then(Value::as_str).unwrap_or("user"),
                    "text": text,
                    "taskId": payload.get("taskId").and_then(Value::as_str),
                    "createdAt": now_ms(),
                });
                let path = self.root.join("messages/messages.jsonl");
                let mut f = OpenOptions::new().create(true).append(true).open(path).map_err(|e| ("internal", e.to_string()))?;
                writeln!(f, "{msg}").map_err(|e| ("internal", e.to_string()))?;
                Ok(msg)
            }
            "rooms.events.list" => {
                let limit = payload.get("limit").and_then(Value::as_u64).unwrap_or(100).clamp(1, 500) as usize;
                let events = self.read_jsonl(&self.root.join("events/events.jsonl"), limit);
                Ok(json!({ "events": events }))
            }
            "rooms.manifest.get" => self.get_manifest(),
            "rooms.manifest.set" => self.set_manifest(&payload),
            _ => Err(("bad-request", format!("Unknown room command: {cmd}"))),
        }
    }

    fn next_task_id(&self) -> String {
        let mut max_num: u64 = 0;
        let mut taken = std::collections::HashSet::new();
        fn register(stem: &str, taken: &mut std::collections::HashSet<u64>, max_num: &mut u64) {
            let Some(digits) = stem.strip_prefix("rtask-") else {
                return;
            };
            if digits.len() != 6 || !digits.bytes().all(|b| b.is_ascii_digit()) {
                return;
            }
            if let Ok(n) = digits.parse::<u64>() {
                taken.insert(n);
                if n > *max_num {
                    *max_num = n;
                }
            }
        }
        // Union of tasks/*.json ids and queue.jsonl ids (§18.9 item 4).
        if let Ok(rd) = fs::read_dir(self.root.join("tasks")) {
            for entry in rd.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                let Some(stem) = name.strip_suffix(".json") else {
                    continue;
                };
                register(stem, &mut taken, &mut max_num);
            }
        }
        if let Ok(text) = fs::read_to_string(self.root.join("tasks").join("queue.jsonl")) {
            for line in text.lines() {
                let Ok(row) = serde_json::from_str::<Value>(line) else {
                    continue;
                };
                if let Some(id) = row.get("id").and_then(Value::as_str) {
                    register(id, &mut taken, &mut max_num);
                }
            }
        }
        // Match Node nextTaskId: wrap 999999 -> 000001 and skip occupied ids.
        let mut next = (max_num + 1) % 1_000_000;
        if next == 0 {
            next = 1;
        }
        loop {
            if !taken.contains(&next) {
                return format!("rtask-{next:06}");
            }
            next = (next + 1) % 1_000_000;
            if next == 0 {
                next = 1;
            }
        }
    }

    fn list_tasks(&self) -> Vec<Value> {
        // Unified Node/Rust behaviour (§17.9, §18.9 item 4): read tasks/*.json (excluding
        // *.result.json, which is a result not a task) and sort by (createdAt, id).
        // queue.jsonl is a projection of these files in that same order.
        let mut tasks: Vec<Value> = Vec::new();
        if let Ok(rd) = fs::read_dir(self.root.join("tasks")) {
            for entry in rd.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                let Some(id) = name.strip_suffix(".json") else {
                    continue;
                };
                if !is_valid_task_id(id) {
                    continue;
                }
                if let Some(v) = read_json(&entry.path()) {
                    tasks.push(v);
                }
            }
        }
        tasks.sort_by(|a, b| {
            let a_created = a.get("createdAt").and_then(Value::as_u64).unwrap_or(0);
            let b_created = b.get("createdAt").and_then(Value::as_u64).unwrap_or(0);
            let a_id = a.get("id").and_then(Value::as_str).unwrap_or("");
            let b_id = b.get("id").and_then(Value::as_str).unwrap_or("");
            a_created.cmp(&b_created).then_with(|| a_id.cmp(b_id))
        });
        tasks
    }

    fn list_knowledge(&self) -> Vec<Value> {
        let mut out = Vec::new();
        if let Ok(rd) = fs::read_dir(self.root.join("knowledge")) {
            for entry in rd.flatten() {
                let path = entry.path();
                if !path.is_file() {
                    continue;
                }
                let filename = entry.file_name().to_string_lossy().to_string();
                if filename.starts_with('.') || filename == "index.json" {
                    continue;
                }
                let content = fs::read_to_string(&path).unwrap_or_default();
                let preview: String = content.chars().take(240).collect();
                out.push(json!({
                    "id": filename,
                    "path": format!("knowledge/{filename}"),
                    "filename": filename,
                    "title": filename.trim_end_matches(".md"),
                    "preview": preview,
                    "bytes": content.len(),
                    "source": "room",
                    "updatedAt": now_ms(),
                }));
            }
        }
        out
    }

    fn read_jsonl(&self, path: &Path, limit: usize) -> Vec<Value> {
        let Ok(raw) = fs::read_to_string(path) else {
            return Vec::new();
        };
        let mut items: Vec<Value> = raw
            .lines()
            .filter_map(|l| serde_json::from_str::<Value>(l).ok())
            .collect();
        if items.len() > limit {
            items.drain(0..items.len() - limit);
        }
        items
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_ids_and_prevents_path_traversal() {
        assert!(is_valid_room_id("room_abc-123"));
        assert!(!is_valid_room_id("../etc"));
        assert!(!is_safe_name("../secret.md"));
        assert!(!is_safe_name("a/b.md"));
        assert!(is_safe_name("notes-v1.md"));
        assert!(is_valid_task_id("rtask-000001"));
        assert!(!is_valid_task_id("rtask-12"));
    }

    #[test]
    fn task_ids_wrap_skip_occupied_and_ignore_result_files() {
        let tmp = std::env::temp_dir().join(format!("ad_room_ids_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let space = RoomSpace::open(&tmp, "room_ids").unwrap();
        let tasks = tmp.join("shared/rooms/room_ids/tasks");
        fs::create_dir_all(&tasks).unwrap();
        fs::write(tasks.join("rtask-999999.json"), r#"{"id":"rtask-999999"}"#).unwrap();
        fs::write(tasks.join("rtask-000001.json"), r#"{"id":"rtask-000001"}"#).unwrap();
        fs::write(tasks.join("rtask-000002.result.json"), r#"{"taskId":"rtask-000002"}"#).unwrap();
        let id = space.next_task_id();
        assert_eq!(id, "rtask-000002");
        assert!(is_valid_task_id(&id));
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn list_tasks_sorts_by_created_at_then_id_and_skips_results() {
        let tmp = std::env::temp_dir().join(format!("ad_room_list_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let space = RoomSpace::open(&tmp, "room_list").unwrap();
        let tasks = tmp.join("shared/rooms/room_list/tasks");
        fs::create_dir_all(&tasks).unwrap();
        fs::write(tasks.join("rtask-000001.json"), r#"{"id":"rtask-000001","createdAt":30}"#).unwrap();
        fs::write(tasks.join("rtask-000002.json"), r#"{"id":"rtask-000002","createdAt":20}"#).unwrap();
        fs::write(tasks.join("rtask-000003.json"), r#"{"id":"rtask-000003","createdAt":20}"#).unwrap();
        fs::write(tasks.join("rtask-000001.result.json"), r#"{"taskId":"rtask-000001","status":"done"}"#).unwrap();
        // Deliberately order the queue differently from (createdAt, id) to prove the
        // task files are the source of truth and the queue is only a projection.
        fs::write(tasks.join("queue.jsonl"), "{\"id\":\"rtask-000001\"}\n{\"id\":\"rtask-000003\"}\n{\"id\":\"rtask-000002\"}\n").unwrap();
        let list = space.list_tasks();
        let ids: Vec<&str> = list.iter().filter_map(|v| v.get("id").and_then(Value::as_str)).collect();
        assert_eq!(ids, vec!["rtask-000002", "rtask-000003", "rtask-000001"]);
        assert!(!list.iter().any(|v| v.get("taskId").is_some()));
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn next_task_id_union_includes_queue_only_ids() {
        let tmp = std::env::temp_dir().join(format!("ad_room_union_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let space = RoomSpace::open(&tmp, "room_union").unwrap();
        let tasks = tmp.join("shared/rooms/room_union/tasks");
        fs::create_dir_all(&tasks).unwrap();
        // A task id present only in queue.jsonl (no .json file) is still occupied.
        fs::write(tasks.join("queue.jsonl"), "{\"id\":\"rtask-000001\"}\n").unwrap();
        let id = space.next_task_id();
        assert_eq!(id, "rtask-000002");
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn safe_name_rejects_hidden_and_underscore_prefixes() {
        assert!(is_safe_name("notes.md"));
        assert!(is_safe_name("План работ.md"));
        assert!(!is_safe_name(".hidden.md"));
        assert!(!is_safe_name("_history"));
        assert!(!is_safe_name("_drafts"));
        assert!(!is_safe_name(" leading.md"));
        assert!(!is_safe_name("CON.md"));
        assert!(!is_safe_name("com1"));
        assert!(!is_safe_name("trailing."));
        assert!(!is_safe_name("trailing "));
        assert!(is_safe_name("console.md"));
        // NFC: decomposed "cafe\u{0301}" (e + combining acute) is not NFC -> rejected;
        // the composed "caf\u{e9}" is NFC -> accepted.
        assert!(!is_safe_name("cafe\u{0301}.md"));
        assert!(is_safe_name("caf\u{e9}.md"));
    }

    #[test]
    fn lock_release_and_ttl_recovery_work() {
        let tmp = std::env::temp_dir().join(format!("ad_room_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let space = RoomSpace::open(&tmp, "room_test").unwrap();

        assert!(space.acquire_lock("task-rtask-000001", "a1").unwrap());
        assert!(!space.acquire_lock("task-rtask-000001", "a2").unwrap());
        space.release_lock("task-rtask-000001");
        assert!(space.acquire_lock("task-rtask-000001", "a2").unwrap());

        // Simulate stale lock from the past.
        let lock_info = tmp.join("shared/rooms/room_test/locks/task-rtask-000001.lock/info");
        fs::write(&lock_info, r#"{"holder":"old","ts":1,"ttl":1000}"#).unwrap();
        assert!(space.acquire_lock("task-rtask-000001", "a3").unwrap());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn task_knowledge_and_message_lifecycle() {
        let tmp = std::env::temp_dir().join(format!("ad_room_flow_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let space = RoomSpace::open(&tmp, "room_flow").unwrap();

        let created = space.dispatch("rooms.tasks.create", &json!({ "title": "Build" })).unwrap();
        let tid = created["taskId"].as_str().unwrap().to_string();
        assert_eq!(tid, "rtask-000001");

        space.dispatch("rooms.tasks.claim", &json!({ "taskId": tid, "agentId": "codex" })).unwrap();
        // Same executor re-claiming (leader retry) increments attempts instead of conflicting.
        let retry_claim = space.dispatch("rooms.tasks.claim", &json!({ "taskId": tid, "agentId": "codex" })).unwrap();
        assert_eq!(retry_claim["ok"], true);
        assert_eq!(retry_claim["attempts"], 2);
        // Different executor receives ok: false while locked.
        let other_claim = space.dispatch("rooms.tasks.claim", &json!({ "taskId": tid, "agentId": "claude" })).unwrap();
        assert_eq!(other_claim["ok"], false);

        let done = space.dispatch("rooms.tasks.finish", &json!({ "taskId": tid, "outcome": "done", "summary": "ok", "artifact": "knowledge/plan.md" })).unwrap();
        assert_eq!(done["status"], "done");
        assert!(!tmp.join(format!("shared/rooms/room_flow/locks/task-{tid}.lock")).exists());

        let created2 = space.dispatch("rooms.tasks.create", &json!({ "prompt": "Cancel me" })).unwrap();
        let tid2 = created2["taskId"].as_str().unwrap().to_string();
        let cancelled = space.dispatch("rooms.tasks.cancel", &json!({ "taskId": tid2, "summary": "user abort" })).unwrap();
        assert_eq!(cancelled["status"], "cancelled");

        assert!(space.dispatch("rooms.knowledge.publish", &json!({ "filename": "index.json", "content": "{}" })).is_err());
        space.dispatch("rooms.knowledge.publish", &json!({ "filename": "plan.md", "content": "# Plan" })).unwrap();
        let doc = space.dispatch("rooms.knowledge.read", &json!({ "filename": "plan.md" })).unwrap();
        assert_eq!(doc["content"], "# Plan");
        assert_eq!(doc["path"], "knowledge/plan.md");

        space.dispatch("rooms.team.set", &json!({ "team": { "mode": "manual", "leader": "agent:h1:codex" } })).unwrap();
        let team = space.dispatch("rooms.team.get", &json!({})).unwrap();
        assert_eq!(team["leader"], "agent:h1:codex");

        space.dispatch("rooms.messages.post", &json!({ "text": "hello", "authorName": "Anton" })).unwrap();
        let msgs = space.dispatch("rooms.messages.list", &json!({ "limit": 10 })).unwrap();
        assert_eq!(msgs["messages"].as_array().unwrap().len(), 1);

        let _ = fs::remove_dir_all(&tmp);
    }
    #[test]
    fn manifest_policy_roundtrip_and_validation() {
        let tmp = std::env::temp_dir().join(format!("ad_room_manifest_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let space = RoomSpace::open(&tmp, "room_manifest").unwrap();
        let legacy = space.dispatch("rooms.manifest.get", &json!({})).unwrap();
        assert_eq!(legacy["exists"], json!(false));
        assert_eq!(legacy["manifest"]["version"], json!(0));
        let saved = space.dispatch("rooms.manifest.set", &json!({
            "manifestPatch": { "policy": { "allowSameHarnessReview": true }, "limits": { "maxRounds": 3 } },
            "expectedVersion": 0, "opId": "op-manifest-1"
        })).unwrap();
        assert_eq!(saved["manifest"]["version"], json!(1));
        assert_eq!(saved["manifest"]["schemaVersion"], json!(2));
        assert_eq!(saved["manifest"]["policy"]["allowSameHarnessReview"], json!(true));
        assert_eq!(saved["manifest"]["limits"]["maxRounds"], json!(3));
        assert!(space.dispatch("rooms.manifest.set", &json!({ "manifestPatch": {}, "expectedVersion": 0 })).is_err());
        assert!(space.dispatch("rooms.manifest.set", &json!({ "manifestPatch": { "features": { "review": true } }, "expectedVersion": 1 })).is_err());
        assert!(space.dispatch("rooms.manifest.set", &json!({ "manifestPatch": { "limits": { "maxRounds": 99 } }, "expectedVersion": 1 })).is_err());
        let stored = space.dispatch("rooms.manifest.get", &json!({})).unwrap();
        assert_eq!(stored["exists"], json!(true));
        assert_eq!(stored["manifest"]["version"], json!(1));
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn task_queue_mirrors_lifecycle() {
        let tmp = std::env::temp_dir().join(format!("ad_room_queue_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let space = RoomSpace::open(&tmp, "room_queue").unwrap();
        let queue_path = tmp.join("shared/rooms/room_queue/tasks/queue.jsonl");
        let read_queue = || -> Vec<Value> {
            fs::read_to_string(&queue_path).unwrap_or_default().lines()
                .filter_map(|line| serde_json::from_str::<Value>(line).ok()).collect()
        };
        let created = space.dispatch("rooms.tasks.create", &json!({ "title": "Queue me" })).unwrap();
        let tid = created["taskId"].as_str().unwrap().to_string();
        let rows = read_queue();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["status"], json!("open"));
        assert_eq!(rows[0]["id"], json!(tid));
        space.dispatch("rooms.tasks.claim", &json!({ "taskId": tid, "agentId": "codex" })).unwrap();
        assert_eq!(read_queue()[0]["status"], json!("in_progress"));
        assert_eq!(read_queue()[0]["attempts"], json!(1));
        space.dispatch("rooms.tasks.finish", &json!({ "taskId": tid, "outcome": "done" })).unwrap();
        assert_eq!(read_queue()[0]["status"], json!("done"));
        let listed = space.dispatch("rooms.tasks.list", &json!({})).unwrap();
        assert_eq!(listed["tasks"].as_array().unwrap().len(), 1);
        let _ = fs::remove_dir_all(&tmp);
    }

}
