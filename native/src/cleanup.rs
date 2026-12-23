use serde_json::{json, Value};
use std::{
    process::{Command, Stdio},
    time::{SystemTime, UNIX_EPOCH},
};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub(crate) fn copy_text_to_clipboard(text: &str) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use std::io::Write;
        let mut child = Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-STA",
                "-Command",
                "[Console]::InputEncoding = [System.Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("无法调用剪贴板：{e}"))?;
        if let Some(mut stdin) = child.stdin.take() {
            stdin
                .write_all(text.as_bytes())
                .map_err(|e| format!("写入剪贴板失败：{e}"))?;
        }
        let status = child
            .wait()
            .map_err(|e| format!("剪贴板操作失败：{e}"))?;
        if !status.success() {
            return Err("复制报告失败。".into());
        }
        return Ok(());
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = text;
        Err("当前平台暂不支持剪贴板复制。".into())
    }
}

pub(crate) fn git_run(root: &str, args: &[&str]) -> Result<String, String> {
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(root)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "Never")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let out = cmd.output().map_err(|e| format!("Git 执行失败：{e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        return Err(if !stderr.is_empty() { stderr } else { stdout });
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

pub(crate) fn build_cleanup_scan(root: &str, base_hint: &str) -> Result<Value, String> {
    let current = git_run(root, &["branch", "--show-current"])
        .unwrap_or_default()
        .trim()
        .to_string();
    let origin_head = git_run(
        root,
        &["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
    )
    .ok()
    .map(|s| s.trim().trim_start_matches("origin/").to_string())
    .filter(|s| !s.is_empty());

    let base = if !base_hint.is_empty() {
        base_hint.to_string()
    } else if let Some(h) = origin_head {
        h
    } else if git_run(root, &["show-ref", "--verify", "--quiet", "refs/heads/main"]).is_ok() {
        "main".to_string()
    } else {
        "master".to_string()
    };

    let base_ref = if git_run(
        root,
        &["show-ref", "--verify", "--quiet", &format!("refs/remotes/origin/{base}")],
    )
    .is_ok()
    {
        format!("origin/{base}")
    } else {
        base.clone()
    };

    let merged_raw = git_run(
        root,
        &["for-each-ref", "--merged", &base_ref, "--format=%(refname:short)|%(objectname)", "refs/heads"],
    )
    .unwrap_or_default();
    let merged: std::collections::HashSet<String> = merged_raw
        .lines()
        .filter_map(|l| l.split('|').next().map(|s| s.trim().to_string()))
        .filter(|s| !s.is_empty())
        .collect();

    let all_local_raw = git_run(
        root,
        &["for-each-ref", "--format=%(refname:short)|%(objectname)|%(worktreepath)|%(upstream:short)", "refs/heads"],
    )
    .unwrap_or_default();

    let remotes_raw = git_run(
        root,
        &["for-each-ref", "--format=%(refname:short)|%(objectname)", "refs/remotes"],
    )
    .unwrap_or_default();
    let mut remote_map: std::collections::HashMap<String, Vec<Value>> = std::collections::HashMap::new();
    for line in remotes_raw.lines() {
        let parts: Vec<&str> = line.split('|').collect();
        if parts.len() < 2 {
            continue;
        }
        let full = parts[0].trim();
        if full.ends_with("/HEAD") || !full.contains('/') {
            continue;
        }
        let mut sp = full.splitn(2, '/');
        let remote = sp.next().unwrap_or("");
        let branch = sp.next().unwrap_or("");
        if remote.is_empty() || branch.is_empty() {
            continue;
        }
        remote_map.entry(branch.to_string()).or_default().push(json!({
            "remote": remote,
            "ref": format!("refs/heads/{branch}"),
            "oid": parts[1].trim(),
        }));
    }

    let mut candidates = Vec::new();
    let mut review = Vec::new();
    let mut blocked = Vec::new();

    for line in all_local_raw.lines() {
        let parts: Vec<&str> = line.split('|').collect();
        if parts.len() < 2 {
            continue;
        }
        let name = parts[0].trim();
        let oid = parts[1].trim();
        let worktree = parts.get(2).copied().unwrap_or("").trim();
        if name.is_empty() {
            continue;
        }
        let is_current = name == current;
        let is_base = name == base || matches!(name, "main" | "master" | "develop");
        let id = format!("branch:{name}");
        let rems = remote_map.remove(name).unwrap_or_default();

        if is_current || is_base {
            blocked.push(json!({
                "id": id,
                "name": name,
                "reason": if is_current { "当前检出分支，已保护" } else { "默认/主干分支，已保护" },
                "worktree": if worktree.is_empty() { Value::Null } else { json!(worktree) },
            }));
            continue;
        }

        if merged.contains(name) {
            let behind = git_run(root, &["rev-list", "--count", &format!("{name}..{base_ref}")])
                .ok()
                .and_then(|s| s.trim().parse::<u64>().ok())
                .unwrap_or(0);
            let deletion = if !worktree.is_empty() {
                json!({ "status": "blocked", "reason": "存在关联工作树，默认保留" })
            } else {
                json!({ "status": "safe", "reason": format!("已完全合入 {base_ref}") })
            };
            candidates.push(json!({
                "id": id,
                "name": name,
                "oid": oid,
                "readOnly": false,
                "recommendation": {
                    "reasons": [format!("已合入 {base_ref}")],
                    "behind": behind,
                },
                "local": {
                    "ref": format!("refs/heads/{name}"),
                    "oid": oid,
                    "worktree": if worktree.is_empty() { Value::Null } else { json!(worktree) },
                    "deletion": deletion,
                },
                "remotes": rems,
            }));
        } else {
            let ahead = git_run(root, &["rev-list", "--count", &format!("{base_ref}..{name}")])
                .ok()
                .and_then(|s| s.trim().parse::<u64>().ok())
                .unwrap_or(0);
            review.push(json!({
                "id": id,
                "name": name,
                "reason": format!("尚未合入 {base_ref}（领先 {ahead} 个提交），请人工复核"),
                "worktree": if worktree.is_empty() { Value::Null } else { json!(worktree) },
            }));
        }
    }

    let remote_names_raw = git_run(root, &["remote"]).unwrap_or_default();
    let ts = now_ms();
    let mut remote_checks = Vec::new();
    for rn in remote_names_raw.lines().map(str::trim).filter(|s| !s.is_empty()) {
        let count = git_run(
            root,
            &["for-each-ref", "--format=%(refname)", &format!("refs/remotes/{rn}")],
        )
        .map(|s| s.lines().filter(|l| !l.trim().is_empty() && !l.ends_with("/HEAD")).count())
        .unwrap_or(0);
        remote_checks.push(json!({
            "remote": rn,
            "ok": true,
            "defaultBranch": base,
            "count": count,
            "at": ts,
        }));
    }

    Ok(json!({
        "scanId": format!("scan-{ts}"),
        "scannedAt": ts,
        "scanning": false,
        "base": base_ref,
        "baseOid": git_run(root, &["rev-parse", &base_ref]).unwrap_or_default().trim(),
        "candidates": candidates,
        "review": review,
        "blocked": blocked,
        "remotes": remote_checks,
        "partial": false,
        "unavailable": false,
    }))
}

/// Text copied by the "copy failure" button next to a failed cleanup item.
pub(crate) fn failure_log(task: &Value, index: Option<usize>) -> Result<String, String> {
    let items = task
        .get("items")
        .and_then(Value::as_array)
        .ok_or_else(|| "该清理任务没有可复制的记录。".to_string())?;
    let item = match index {
        Some(i) => items
            .get(i)
            .ok_or_else(|| "找不到对应的清理记录。".to_string())?,
        None => items
            .iter()
            .find(|x| x.get("status").and_then(Value::as_str) == Some("failed"))
            .ok_or_else(|| "没有失败记录可复制。".to_string())?,
    };
    let text = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let mut out = Vec::new();
    for (label, key) in [("分支", "name"), ("仓库", "repo"), ("工作树", "worktree"), ("状态", "status"), ("信息", "message")] {
        let value = text(item, key);
        if !value.is_empty() {
            out.push(format!("{label}：{value}"));
        }
    }
    if let Some(failure) = item.get("failure") {
        for (label, key) in [("提示", "hint"), ("详情", "detail"), ("命令", "command")] {
            let value = text(failure, key);
            if !value.is_empty() {
                out.push(format!("{label}：{value}"));
            }
        }
    }
    if let Some(done) = item.get("completed").and_then(Value::as_array) {
        let names: Vec<&str> = done.iter().filter_map(Value::as_str).collect();
        if !names.is_empty() {
            out.push(format!("已完成：{}", names.join("、")));
        }
    }
    if out.is_empty() {
        return Err("该记录没有可复制的内容。".into());
    }
    Ok(out.join("\n"))
}

pub(crate) fn format_task_report(task: &Value) -> String {
    let mut out = Vec::new();
    let title = task.get("title").and_then(Value::as_str).unwrap_or("清理任务");
    let repo = task.get("repo").and_then(Value::as_str).unwrap_or("");
    let state = task.get("status").and_then(Value::as_str).unwrap_or("");
    out.push(format!("{title}（{state}）"));
    if !repo.is_empty() {
        out.push(format!("仓库：{repo}"));
    }
    if let Some(items) = task.get("items").and_then(Value::as_array) {
        for item in items {
            let name = item.get("name").and_then(Value::as_str).unwrap_or("");
            let st = item.get("status").and_then(Value::as_str).unwrap_or("");
            let msg = item.get("message").and_then(Value::as_str).unwrap_or("");
            out.push(format!("- {name} [{st}] {msg}"));
        }
    }
    out.join("\n")
}
