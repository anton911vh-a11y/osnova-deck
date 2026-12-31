use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use crate::sync_util::LockExt;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc;

use crate::config::HostConfig;
use crate::protocol::now_iso_utc_approx;
use crate::proxy::OutTx;
use crate::registry::merge_agents;
use crate::tools::validate_cwd;

static NEXT_RPC_ID: AtomicU64 = AtomicU64::new(1);

fn send_json(out: &OutTx, value: Value) {
    if let Ok(line) = serde_json::to_string(&value) {
        let _ = out.send(line);
    }
}

struct PendingRoute {
    channel_id: String,
    original_id: Value,
}

struct AgentHub {
    stdin_tx: mpsc::UnboundedSender<String>,
    channels: Arc<Mutex<HashSet<String>>>,
    routes: Arc<Mutex<HashMap<u64, PendingRoute>>>,
    shutdown_tx: Option<tokio::sync::oneshot::Sender<()>>,
}

impl AgentHub {
    fn detach(&self, channel_id: &str) {
        self.channels.lock_safe().remove(channel_id);
        self.routes
            .lock_safe()
            .retain(|_, route| route.channel_id != channel_id);
    }

    fn stop(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        let channels = std::mem::take(&mut *self.channels.lock_safe());
        self.routes.lock_safe().clear();
        drop(channels);
    }
}

/// Multi-client JSON-RPC 2.0 ACP hub over stdio child processes.
pub struct AcpManager {
    out: OutTx,
    spawn_lock: tokio::sync::Mutex<()>,
    hubs: Arc<Mutex<HashMap<String, AgentHub>>>,
    channel_agent: Arc<Mutex<HashMap<String, String>>>,
}

impl AcpManager {
    pub fn new(out: OutTx) -> Self {
        Self {
            out,
            spawn_lock: tokio::sync::Mutex::new(()),
            hubs: Arc::new(Mutex::new(HashMap::new())),
            channel_agent: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub async fn open(&self, cfg: &HostConfig, agent_id: &str, channel_id: &str) {
        if self.channel_agent.lock_safe().contains_key(channel_id) {
            send_json(&self.out, json!({ "type": "acp.ready", "channelId": channel_id }));
            return;
        }

        let has_hub = self.hubs.lock_safe().contains_key(agent_id);
        if !has_hub {
            let _guard = self.spawn_lock.lock().await;
            if !self.hubs.lock_safe().contains_key(agent_id) {
                let agents = merge_agents(cfg).await;
                let Some(agent) = agents.into_iter().find(|a| a.id == agent_id) else {
                    send_json(&self.out, json!({
                        "type": "acp.error",
                        "channelId": channel_id,
                        "error": { "code": "not-found", "message": format!("Agent '{agent_id}' not found") }
                    }));
                    return;
                };
                if !agent.capabilities.acp {
                    send_json(&self.out, json!({
                        "type": "acp.error",
                        "channelId": channel_id,
                        "error": { "code": "bad-request", "message": format!("Agent '{agent_id}' does not support ACP") }
                    }));
                    return;
                }
                let Some(cmd) = agent.command else {
                    send_json(&self.out, json!({
                        "type": "acp.error",
                        "channelId": channel_id,
                        "error": { "code": "agent-error", "message": "Agent command is missing" }
                    }));
                    return;
                };
                let validated_cwd = match agent.cwd.as_deref().filter(|s| !s.trim().is_empty()) {
                    Some(raw_cwd) => match validate_cwd(raw_cwd, &cfg.allowed_workspaces) {
                        Ok(path) => Some(path),
                        Err(err) => {
                            send_json(&self.out, json!({
                                "type": "acp.error",
                                "channelId": channel_id,
                                "error": { "code": "forbidden", "message": err }
                            }));
                            return;
                        }
                    },
                    None => None,
                };
                let args = agent.args.unwrap_or_default();
                if let Err(err) = self.spawn_hub_with_cwd(agent_id, &cmd, &args, validated_cwd.as_deref()) {
                    send_json(&self.out, json!({
                        "type": "acp.error",
                        "channelId": channel_id,
                        "error": { "code": "agent-error", "message": err }
                    }));
                    return;
                }
            }
        }

        if let Some(hub) = self.hubs.lock_safe().get(agent_id) {
            hub.channels.lock_safe().insert(channel_id.to_string());
        }
        self.channel_agent
            .lock_safe()
            .insert(channel_id.to_string(), agent_id.to_string());
        send_json(&self.out, json!({ "type": "acp.ready", "channelId": channel_id }));
    }

    #[cfg(test)]
    pub fn spawn_hub(&self, agent_id: &str, command: &str, args: &[String]) -> Result<(), String> {
        self.spawn_hub_with_cwd(agent_id, command, args, None)
    }

    pub fn spawn_hub_with_cwd(
        &self,
        agent_id: &str,
        command: &str,
        args: &[String],
        cwd: Option<&std::path::Path>,
    ) -> Result<(), String> {
        let mut cmd = Command::new(command);
        cmd.args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        if let Some(dir) = cwd {
            cmd.current_dir(dir);
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn ACP agent '{command}': {e}"))?;

        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| "Failed to open ACP stdin".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Failed to open ACP stdout".to_string())?;

        let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
        let (shutdown_tx, mut shutdown_rx) = tokio::sync::oneshot::channel::<()>();
        let channels: Arc<Mutex<HashSet<String>>> = Arc::new(Mutex::new(HashSet::new()));
        let routes: Arc<Mutex<HashMap<u64, PendingRoute>>> = Arc::new(Mutex::new(HashMap::new()));

        let out_writer = self.out.clone();
        let channels_reader = channels.clone();
        let routes_reader = routes.clone();
        let hubs_cleanup = self.hubs.clone();
        let chan_agent_cleanup = self.channel_agent.clone();
        let aid = agent_id.to_string();

        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            loop {
                tokio::select! {
                    _ = &mut shutdown_rx => {
                        let _ = child.kill().await;
                        break;
                    }
                    outgoing = stdin_rx.recv() => match outgoing {
                        Some(line) => {
                            if stdin.write_all(line.as_bytes()).await.is_err()
                                || stdin.write_all(b"\n").await.is_err()
                                || stdin.flush().await.is_err()
                            {
                                break;
                            }
                        }
                        None => break,
                    },
                    incoming = lines.next_line() => match incoming {
                        Ok(Some(line)) => {
                            let trimmed = line.trim();
                            if trimmed.is_empty() { continue; }
                            let Ok(mut msg) = serde_json::from_str::<Value>(trimmed) else { continue; };
                            let is_response = msg.get("method").is_none()
                                && (msg.get("result").is_some() || msg.get("error").is_some());
                            if is_response {
                                if let Some(internal_id) = msg.get("id").and_then(Value::as_u64) {
                                    let route = routes_reader.lock_safe().remove(&internal_id);
                                    if let Some(route) = route {
                                        msg["id"] = route.original_id;
                                        if let Ok(data) = serde_json::to_string(&msg) {
                                            send_json(&out_writer, json!({
                                                "type": "acp.frame",
                                                "channelId": route.channel_id,
                                                "data": data,
                                            }));
                                        }
                                    }
                                }
                            } else {
                                // Notification or agent-initiated request: broadcast to attached channels.
                                let targets: Vec<String> = channels_reader.lock_safe().iter().cloned().collect();
                                for ch in targets {
                                    send_json(&out_writer, json!({
                                        "type": "acp.frame",
                                        "channelId": ch,
                                        "data": trimmed,
                                    }));
                                }
                            }
                        }
                        Ok(None) | Err(_) => break,
                    }
                }
            }

            let closed: Vec<String> = channels_reader.lock_safe().drain().collect();
            routes_reader.lock_safe().clear();
            {
                let mut map = chan_agent_cleanup.lock_safe();
                for ch in &closed {
                    map.remove(ch);
                }
            }
            hubs_cleanup.lock_safe().remove(&aid);
            for ch in closed {
                send_json(&out_writer, json!({ "type": "acp.close", "channelId": ch }));
            }
        });

        self.hubs.lock_safe().insert(
            agent_id.to_string(),
            AgentHub {
                stdin_tx,
                channels,
                routes,
                shutdown_tx: Some(shutdown_tx),
            },
        );
        Ok(())
    }

    pub fn send_frame(&self, channel_id: &str, data: &str, allowed_workspaces: &[String]) {
        let Ok(mut msg) = serde_json::from_str::<Value>(data) else {
            return;
        };
        // Fast-path local health check.
        if msg.get("method").and_then(Value::as_str) == Some("x/ping") {
            if let Some(id) = msg.get("id").cloned() {
                let resp = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "pong": true, "now": now_iso_utc_approx() },
                });
                if let Ok(line) = serde_json::to_string(&resp) {
                    send_json(&self.out, json!({ "type": "acp.frame", "channelId": channel_id, "data": line }));
                }
            }
            return;
        }

        let Some(agent_id) = self.channel_agent.lock_safe().get(channel_id).cloned() else {
            return;
        };
        if let Some(method) = msg.get("method").and_then(Value::as_str) {
            if matches!(method, "session/new" | "session/resume" | "session/load") {
                let raw_cwd = msg.pointer("/params/cwd").and_then(Value::as_str);
                let check = match raw_cwd {
                    Some(cwd) => validate_cwd(cwd, allowed_workspaces),
                    None => Err("Expected a cwd string".to_string()),
                };
                if let Err(err) = check {
                    if let Some(id) = msg.get("id").cloned() {
                        let resp = json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "error": { "code": -32602, "message": err },
                        });
                        if let Ok(line) = serde_json::to_string(&resp) {
                            send_json(&self.out, json!({ "type": "acp.frame", "channelId": channel_id, "data": line }));
                        }
                    }
                    return;
                }
            }
        }
        if let (Some(method), Some(id)) = (msg.get("method").and_then(Value::as_str), msg.get("id").cloned()) {
            let params = msg.get("params").unwrap_or(&Value::Null);
            if method == "x/chats/handoff" {
                let resp = match crate::handoff::handoff_from_payload(params) {
                    Ok(pkt) => json!({ "jsonrpc": "2.0", "id": id, "result": pkt }),
                    Err(err) => json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32602, "message": err } }),
                };
                if let Ok(line) = serde_json::to_string(&resp) {
                    send_json(&self.out, json!({ "type": "acp.frame", "channelId": channel_id, "data": line }));
                }
                return;
            }
            if let Some(res) = crate::chats::handle_local_chat_rpc(&agent_id, method, params) {
                let resp = json!({ "jsonrpc": "2.0", "id": id, "result": res });
                if let Ok(line) = serde_json::to_string(&resp) {
                    send_json(&self.out, json!({ "type": "acp.frame", "channelId": channel_id, "data": line }));
                }
                return;
            }
        }
        let hubs = self.hubs.lock_safe();
        let Some(hub) = hubs.get(&agent_id) else {
            return;
        };

        if let (Some(_method), Some(original_id)) = (msg.get("method"), msg.get("id").cloned()) {
            let internal_id = NEXT_RPC_ID.fetch_add(1, Ordering::Relaxed);
            hub.routes.lock_safe().insert(
                internal_id,
                PendingRoute {
                    channel_id: channel_id.to_string(),
                    original_id,
                },
            );
            msg["id"] = Value::from(internal_id);
        }
        if let Ok(line) = serde_json::to_string(&msg) {
            let _ = hub.stdin_tx.send(line);
        }
    }

    pub fn close(&self, channel_id: &str) {
        if let Some(agent_id) = self.channel_agent.lock_safe().remove(channel_id) {
            if let Some(hub) = self.hubs.lock_safe().get(&agent_id) {
                hub.detach(channel_id);
            }
        }
    }

    pub fn stop_agent(&self, agent_id: &str) {
        let removed_channels: Vec<String> = {
            let mut map = self.channel_agent.lock_safe();
            let matching: Vec<String> = map
                .iter()
                .filter(|(_, aid)| aid.as_str() == agent_id)
                .map(|(cid, _)| cid.clone())
                .collect();
            for cid in &matching {
                map.remove(cid);
            }
            matching
        };
        if let Some(mut hub) = self.hubs.lock_safe().remove(agent_id) {
            hub.stop();
        }
        for cid in removed_channels {
            send_json(&self.out, json!({ "type": "acp.close", "channelId": cid }));
        }
    }

    pub fn disconnect(&self) {
        self.channel_agent.lock_safe().clear();
        let hubs = std::mem::take(&mut *self.hubs.lock_safe());
        for (_, mut hub) in hubs {
            hub.stop();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn remaps_duplicate_ids_and_handles_local_ping() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let manager = AcpManager::new(tx);
        // Tiny fake ACP agent: reads each JSON line and echoes back a result with the same id.
        let script = r#"while IFS= read -r line; do
          id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
          if [ -n "$id" ]; then
            printf '{"jsonrpc":"2.0","id":%s,"result":{"echo":%s}}\n' "$id" "$id"
          fi
        done"#;
        manager
            .spawn_hub("fake", "/bin/sh", &["-c".to_string(), script.to_string()])
            .unwrap();
        {
            let hubs = manager.hubs.lock_safe();
            let hub = hubs.get("fake").unwrap();
            hub.channels.lock_safe().insert("c1".to_string());
            hub.channels.lock_safe().insert("c2".to_string());
        }
        {
            let mut map = manager.channel_agent.lock_safe();
            map.insert("c1".to_string(), "fake".to_string());
            map.insert("c2".to_string(), "fake".to_string());
        }

        // Local x/ping
        manager.send_frame("c1", r#"{"jsonrpc":"2.0","id":99,"method":"x/ping"}"#, &[]);
        let ping_line = rx.recv().await.unwrap();
        let ping_frame: Value = serde_json::from_str(&ping_line).unwrap();
        assert_eq!(ping_frame["channelId"], "c1");
        let ping_rpc: Value = serde_json::from_str(ping_frame["data"].as_str().unwrap()).unwrap();
        assert_eq!(ping_rpc["id"], 99);
        assert_eq!(ping_rpc["result"]["pong"], true);

        // Same client id=1 from two distinct channels
        manager.send_frame("c1", r#"{"jsonrpc":"2.0","id":1,"method":"session/list"}"#, &[]);
        manager.send_frame("c2", r#"{"jsonrpc":"2.0","id":1,"method":"session/list"}"#, &[]);

        let mut seen = HashSet::new();
        for _ in 0..2 {
            let raw = tokio::time::timeout(std::time::Duration::from_secs(3), rx.recv())
                .await
                .unwrap()
                .unwrap();
            let frame: Value = serde_json::from_str(&raw).unwrap();
            let ch = frame["channelId"].as_str().unwrap().to_string();
            let rpc: Value = serde_json::from_str(frame["data"].as_str().unwrap()).unwrap();
            assert_eq!(rpc["id"], 1);
            seen.insert(ch);
        }
        assert!(seen.contains("c1"));
        assert!(seen.contains("c2"));

        // Rejects session/new when cwd is outside allowed_workspaces
        let tmp = std::env::temp_dir().join(format!("ad_acp_cwd_{}", std::process::id()));
        let allowed = tmp.join("allowed");
        let forbidden = tmp.join("forbidden");
        let _ = std::fs::create_dir_all(&allowed);
        let _ = std::fs::create_dir_all(&forbidden);
        let allowed_str = std::fs::canonicalize(&allowed).unwrap().to_string_lossy().to_string();

        manager.send_frame(
            "c1",
            &json!({"jsonrpc":"2.0","id":77,"method":"session/new","params":{"cwd": forbidden.to_string_lossy()}}).to_string(),
            &[allowed_str.clone()],
        );
        let err_raw = tokio::time::timeout(std::time::Duration::from_secs(3), rx.recv()).await.unwrap().unwrap();
        let err_frame: Value = serde_json::from_str(&err_raw).unwrap();
        let err_rpc: Value = serde_json::from_str(err_frame["data"].as_str().unwrap()).unwrap();
        assert_eq!(err_rpc["id"], 77);
        assert_eq!(err_rpc["error"]["code"], -32602);

        // Allows session/new when cwd is inside allowed_workspaces
        manager.send_frame(
            "c1",
            &json!({"jsonrpc":"2.0","id":78,"method":"session/new","params":{"cwd": allowed_str}}).to_string(),
            &[allowed_str],
        );
        let ok_raw = tokio::time::timeout(std::time::Duration::from_secs(3), rx.recv()).await.unwrap().unwrap();
        let ok_frame: Value = serde_json::from_str(&ok_raw).unwrap();
        let ok_rpc: Value = serde_json::from_str(ok_frame["data"].as_str().unwrap()).unwrap();
        assert_eq!(ok_rpc["id"], 78);
        assert!(ok_rpc.get("result").is_some());
        let _ = std::fs::remove_dir_all(&tmp);

        manager.close("c1");
        manager.disconnect();
    }
}
