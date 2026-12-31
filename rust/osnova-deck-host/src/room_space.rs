use serde_json::{json, Value};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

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
    let mut chars = name.chars();
    // Match the Node safeName rule: the first character must be a letter/number,
    // not a dot/underscore (which would hide the file or collide with _history/_drafts).
    match chars.next() {
        Some(first) if first.is_alphanumeric() => {}
        _ => return false,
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
}

impl RoomSpace {
    pub fn open(home: &Path, room_id: &str) -> Result<Self, (&'static str, String)> {
        if !is_valid_room_id(room_id) {
            return Err(("bad-request", "Invalid roomId".to_string()));
        }
        Ok(Self {
            root: home.join("shared").join("rooms").join(room_id),
        })
    }

    fn ensure(&self) -> Result<(), String> {
        for sub in ["knowledge/_drafts", "tasks", "locks", "agents", "events", "messages"] {
            fs::create_dir_all(self.root.join(sub)).map_err(|e| e.to_string())?;
        }
        Ok(())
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
            _ => Err(("bad-request", format!("Unknown room command: {cmd}"))),
        }
    }

    fn next_task_id(&self) -> String {
        let mut max_num: u64 = 0;
        let mut taken = std::collections::HashSet::new();
        if let Ok(rd) = fs::read_dir(self.root.join("tasks")) {
            for entry in rd.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                let Some(stem) = name.strip_suffix(".json").and_then(|s| s.strip_prefix("rtask-")) else {
                    continue;
                };
                if stem.len() != 6 || !stem.bytes().all(|b| b.is_ascii_digit()) {
                    continue;
                }
                if let Ok(n) = stem.parse::<u64>() {
                    taken.insert(n);
                    if n > max_num {
                        max_num = n;
                    }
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
        let mut tasks: Vec<(String, Value)> = Vec::new();
        if let Ok(rd) = fs::read_dir(self.root.join("tasks")) {
            for entry in rd.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                // Only task metadata files; tasks/rtask-NNNNNN.result.json is a result, not a task.
                let Some(id) = name.strip_suffix(".json") else {
                    continue;
                };
                if !is_valid_task_id(id) {
                    continue;
                }
                if let Some(v) = read_json(&entry.path()) {
                    tasks.push((id.to_string(), v));
                }
            }
        }
        // Node listTasks returns queue.jsonl order; follow it when present, then append
        // any task files not represented in the queue, sorted deterministically.
        let mut out = Vec::new();
        let mut seen = std::collections::HashSet::new();
        if let Ok(text) = fs::read_to_string(self.root.join("tasks").join("queue.jsonl")) {
            for line in text.lines() {
                let Ok(value) = serde_json::from_str::<Value>(line) else {
                    continue;
                };
                let Some(id) = value.get("id").and_then(Value::as_str) else {
                    continue;
                };
                if !is_valid_task_id(id) || !seen.insert(id.to_string()) {
                    continue;
                }
                if let Some(pos) = tasks.iter().position(|(tid, _)| tid == id) {
                    out.push(tasks.remove(pos).1);
                }
            }
        }
        tasks.sort_by(|a, b| {
            let a_created = a.1.get("createdAt").and_then(Value::as_u64).unwrap_or(0);
            let b_created = b.1.get("createdAt").and_then(Value::as_u64).unwrap_or(0);
            a_created.cmp(&b_created).then_with(|| a.0.cmp(&b.0))
        });
        out.extend(tasks.into_iter().map(|(_, value)| value));
        out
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
    fn list_tasks_skips_result_files_and_follows_queue_order() {
        let tmp = std::env::temp_dir().join(format!("ad_room_list_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let space = RoomSpace::open(&tmp, "room_list").unwrap();
        let tasks = tmp.join("shared/rooms/room_list/tasks");
        fs::create_dir_all(&tasks).unwrap();
        fs::write(tasks.join("rtask-000001.json"), r#"{"id":"rtask-000001","createdAt":30}"#).unwrap();
        fs::write(tasks.join("rtask-000002.json"), r#"{"id":"rtask-000002","createdAt":20}"#).unwrap();
        fs::write(tasks.join("rtask-000001.result.json"), r#"{"taskId":"rtask-000001","status":"done"}"#).unwrap();
        fs::write(tasks.join("queue.jsonl"), "{\"id\":\"rtask-000002\"}\n{\"id\":\"rtask-000001\"}\n").unwrap();
        let list = space.list_tasks();
        let ids: Vec<&str> = list.iter().filter_map(|v| v.get("id").and_then(Value::as_str)).collect();
        assert_eq!(ids, vec!["rtask-000002", "rtask-000001"]);
        assert!(!list.iter().any(|v| v.get("taskId").is_some()));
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
}
