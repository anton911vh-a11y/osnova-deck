use serde_json::{json, Value};
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use tokio::process::Command;

const SENSITIVE_SEGMENTS: &[&str] = &[
    ".ssh",
    ".gnupg",
    ".aws",
    ".osnova-deck",
    ".dsh",
    ".kube",
    ".claude",
    ".codex",
    ".docker",
    "keychains",
];

pub fn has_sensitive_segment(path: &Path) -> bool {
    let mut prev = String::new();
    for comp in path.components() {
        let seg = comp.as_os_str().to_string_lossy().to_ascii_lowercase();
        if SENSITIVE_SEGMENTS.contains(&seg.as_str()) {
            return true;
        }
        if prev == ".git" && (seg == "hooks" || seg == "config") {
            return true;
        }
        prev = seg;
    }
    false
}

pub fn validate_cwd(raw: &str, allowed_roots: &[String]) -> Result<PathBuf, String> {
    let target = fs::canonicalize(raw)
        .map_err(|_| format!("Working directory does not exist: {raw}"))?;
    if !target.is_dir() {
        return Err(format!("Working directory is not a directory: {raw}"));
    }
    if has_sensitive_segment(&target) {
        return Err("Access to sensitive directory is denied".to_string());
    }
    let allowed = allowed_roots.iter().any(|root| {
        fs::canonicalize(Path::new(root))
            .map(|r| target.starts_with(r))
            .unwrap_or(false)
    });
    if !allowed {
        return Err("Working directory is outside allowedWorkspaces".to_string());
    }
    Ok(target)
}

pub fn validate_workspace_roots(raw: &Value) -> Result<Vec<String>, String> {
    let arr = raw
        .as_array()
        .ok_or_else(|| "allowedWorkspaces must be an array".to_string())?;
    let mut out = Vec::new();
    for item in arr {
        let s = item
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "Invalid workspace path".to_string())?;
        let canon = fs::canonicalize(s)
            .map_err(|_| format!("Workspace directory does not exist: {s}"))?;
        if !canon.is_dir() {
            return Err(format!("Workspace path is not a directory: {s}"));
        }
        if has_sensitive_segment(&canon) {
            return Err(format!("Workspace path is restricted: {s}"));
        }
        let s_canon = canon.to_string_lossy().to_string();
        if !out.contains(&s_canon) {
            out.push(s_canon);
        }
    }
    Ok(out)
}

pub fn browse_workspaces(
    allowed_roots: &[String],
    requested: Option<&str>,
    restrict_to_allowed: bool,
) -> Result<Value, String> {
    let fallback_home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_else(|_| ".".to_string());
    let existing_root = allowed_roots.iter().find(|r| {
        fs::canonicalize(Path::new(r))
            .map(|p| p.is_dir() && !has_sensitive_segment(&p))
            .unwrap_or(false)
    });
    let default_root = existing_root
        .map(String::as_str)
        .unwrap_or_else(|| {
            if restrict_to_allowed {
                allowed_roots.first().map(String::as_str).unwrap_or(".")
            } else {
                fallback_home.as_str()
            }
        });
    let target_raw = requested.filter(|s| !s.trim().is_empty()).unwrap_or(default_root);
    let target = if restrict_to_allowed {
        validate_cwd(target_raw, allowed_roots)?
    } else {
        let canon = fs::canonicalize(target_raw)
            .map_err(|_| format!("Working directory does not exist: {target_raw}"))?;
        if !canon.is_dir() {
            return Err(format!("Working directory is not a directory: {target_raw}"));
        }
        if has_sensitive_segment(&canon) {
            return Err("Access to sensitive directory is denied".to_string());
        }
        canon
    };

    let mut entries = Vec::new();
    let rd = fs::read_dir(&target).map_err(|e| format!("Failed to read directory: {e}"))?;
    for entry in rd.flatten() {
        let path = entry.path();
        let file_type = match entry.file_type() {
            Ok(ft) => ft,
            Err(_) => continue,
        };
        if !file_type.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') || name == "node_modules" {
            continue;
        }
        if has_sensitive_segment(&path) {
            continue;
        }
        entries.push(json!({
            "name": name,
            "path": path.to_string_lossy().to_string(),
            "isDir": true,
        }));
    }
    entries.sort_by(|a, b| {
        a.get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_lowercase()
            .cmp(&b.get("name").and_then(Value::as_str).unwrap_or("").to_lowercase())
    });
    entries.truncate(200);

    let parent = target.parent().filter(|p| *p != target).and_then(|p| {
        if has_sensitive_segment(p) {
            return None;
        }
        if restrict_to_allowed {
            let ok = allowed_roots.iter().any(|root| {
                fs::canonicalize(Path::new(root))
                    .map(|r| p.starts_with(r))
                    .unwrap_or(false)
            });
            if !ok {
                return None;
            }
        }
        Some(p.to_string_lossy().to_string())
    });

    Ok(json!({
        "path": target.to_string_lossy().to_string(),
        "parent": parent,
        "entries": entries,
        "roots": allowed_roots,
    }))
}

pub fn redact_secrets(input: &str, extra_secrets: &[&str]) -> String {
    let mut out = input.to_string();
    for secret in extra_secrets {
        if secret.len() >= 8 {
            out = out.replace(secret, "[REDACTED]");
        }
    }
    // Redact Bearer tokens and common key=value secrets.
    let mut result = String::with_capacity(out.len());
    for line in out.lines() {
        let lower = line.to_ascii_lowercase();
        if lower.contains("bearer ")
            || lower.contains("hosttoken")
            || lower.contains("apikey")
            || lower.contains("api_key")
            || lower.contains("password=")
        {
            if let Some(idx) = lower.find("bearer ") {
                result.push_str(&line[..idx + 7]);
                result.push_str("[REDACTED]");
            } else {
                result.push_str("[REDACTED LINE]");
            }
        } else {
            result.push_str(line);
        }
        result.push('\n');
    }
    if !out.ends_with('\n') && result.ends_with('\n') {
        result.pop();
    }
    result
}

fn read_tail_text(path: &Path, max_bytes: u64) -> String {
    let Ok(mut file) = fs::File::open(path) else {
        return String::new();
    };
    let Ok(meta) = file.metadata() else {
        return String::new();
    };
    let size = meta.len();
    if size == 0 {
        return String::new();
    }
    let len = size.min(max_bytes);
    let offset = size - len;
    if file.seek(SeekFrom::Start(offset)).is_err() {
        return String::new();
    }
    let mut buf = Vec::with_capacity(len as usize);
    if file.read_to_end(&mut buf).is_err() {
        return String::new();
    }
    let text = String::from_utf8_lossy(&buf).into_owned();
    if offset > 0 {
        if let Some(nl) = text.find('\n') {
            return text[nl + 1..].to_string();
        }
    }
    text
}

pub fn read_host_logs(home: &Path, lines: usize, extra_secrets: &[&str]) -> Value {
    let clamped = lines.clamp(1, 2000);
    let candidate = [home.join("logs").join("host.log"), home.join("host.log")]
        .into_iter()
        .find(|p| p.exists())
        .unwrap_or_else(|| home.join("logs").join("host.log"));
    let content = read_tail_text(&candidate, 128 * 1024);
    let all_lines: Vec<&str> = content.lines().filter(|l| !l.is_empty()).collect();
    let start = all_lines.len().saturating_sub(clamped);
    let tail: Vec<String> = all_lines[start..]
        .iter()
        .map(|l| redact_secrets(l, extra_secrets))
        .collect();
    json!({
        "path": candidate.to_string_lossy().to_string(),
        "lines": tail,
    })
}

async fn run_git(cwd: &Path, args: &[&str]) -> String {
    let mut cmd = Command::new("git");
    cmd.args(args).current_dir(cwd).kill_on_drop(true);
    match tokio::time::timeout(std::time::Duration::from_secs(10), cmd.output()).await {
        Ok(Ok(out)) => String::from_utf8_lossy(&out.stdout).trim_end().to_string(),
        _ => String::new(),
    }
}

pub async fn git_summary(cwd_raw: &str, allowed_roots: &[String]) -> Result<Value, String> {
    let cwd = validate_cwd(cwd_raw, allowed_roots)?;
    let branch = run_git(&cwd, &["branch", "--show-current"]).await;
    let status = run_git(&cwd, &["status", "--short"]).await;
    let diff_stat = run_git(&cwd, &["diff", "--stat"]).await;
    let mut diff = run_git(&cwd, &["diff"]).await;
    const MAX_DIFF: usize = 64_000;
    let truncated = diff.len() > MAX_DIFF;
    if truncated {
        let mut end = MAX_DIFF;
        while !diff.is_char_boundary(end) {
            end -= 1;
        }
        diff.truncate(end);
    }
    let clean = status.trim().is_empty() && diff.trim().is_empty();
    Ok(json!({
        "branch": branch,
        "status": status,
        "diffStat": diff_stat,
        "diff": diff,
        "truncated": truncated,
        "clean": clean,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_sensitive_segments_and_outside_roots() {
        let tmp = std::env::temp_dir().join(format!("ad_tools_test_{}", std::process::id()));
        let ws = tmp.join("ws");
        let ssh = ws.join(".ssh");
        let _ = fs::create_dir_all(&ssh);
        let root_str = fs::canonicalize(&ws).unwrap().to_string_lossy().to_string();

        assert!(validate_cwd(&ws.to_string_lossy(), &[root_str.clone()]).is_ok());
        assert!(validate_cwd(&ssh.to_string_lossy(), &[root_str.clone()]).is_err());
        assert!(validate_cwd(&tmp.to_string_lossy(), &[root_str]).is_err());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn redacts_tokens_and_extra_secrets() {
        let text = "ok line\nAuthorization: Bearer super_secret_token_123\nhostToken=abcdefgh1234";
        let out = redact_secrets(text, &["abcdefgh1234"]);
        assert!( out.contains("ok line") );
        assert!(!out.contains("super_secret_token_123"));
        assert!(!out.contains("abcdefgh1234"));
    }

    #[test]
    fn restricts_collaborator_browse_and_tail_reads_large_host_logs() {
        let tmp = std::env::temp_dir().join(format!("ad_tools_browse_{}", std::process::id()));
        let allowed = tmp.join("allowed");
        let child = allowed.join("proj");
        let outside = tmp.join("outside");
        let logs_dir = tmp.join("logs");
        let _ = fs::create_dir_all(&child);
        let _ = fs::create_dir_all(&outside);
        let _ = fs::create_dir_all(&logs_dir);
        let root_str = fs::canonicalize(&allowed).unwrap().to_string_lossy().to_string();

        // Collaborator cannot browse outside allowed_roots and parent at root is null
        assert!(browse_workspaces(&[root_str.clone()], Some(&outside.to_string_lossy()), true).is_err());
        let restricted = browse_workspaces(&[root_str.clone()], Some(&root_str), true).unwrap();
        assert!(restricted["parent"].is_null());

        // Owner can browse tmp above allowed_roots
        let owner_view = browse_workspaces(&[root_str], Some(&tmp.to_string_lossy()), false).unwrap();
        let names: Vec<&str> = owner_view["entries"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|e| e["name"].as_str())
            .collect();
        assert!(names.contains(&"allowed") && names.contains(&"outside"));

        // Large log (>128 KiB) tail-reads cleanly without partial leading line
        let mut big = String::new();
        for i in 0..3500 {
            big.push_str(&format!("log-{i:05}-{}\n", "x".repeat(48)));
        }
        fs::write(logs_dir.join("host.log"), big).unwrap();
        let res = read_host_logs(&tmp, 40, &[]);
        let lines = res["lines"].as_array().unwrap();
        assert_eq!(lines.len(), 40);
        assert!(lines[0].as_str().unwrap().starts_with("log-"));
        assert!(lines[39].as_str().unwrap().starts_with("log-03499-"));

        let _ = fs::remove_dir_all(&tmp);
    }
}
