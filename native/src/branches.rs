use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::Path,
    process::{Command, Stdio},
    time::{SystemTime, UNIX_EPOCH},
};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Background refresh cadence matching V1 (`15 minutes`).
pub(crate) const INDEX_TTL_MS: u64 = 15 * 60_000;

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn git_raw(repo: &str, args: &[&str]) -> Result<Vec<u8>, String> {
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(repo)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "Never")
        .env("GIT_NO_LAZY_FETCH", "1")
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
    Ok(out.stdout)
}

fn git_text(repo: &str, args: &[&str]) -> Result<String, String> {
    let bytes = git_raw(repo, args)?;
    Ok(String::from_utf8_lossy(&bytes).to_string())
}

/// Parses `git worktree list --porcelain -z` into a map of `refs/heads/...` -> worktree path.
fn parse_worktrees(raw: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for block in raw.split("\0\0").filter(|b| !b.is_empty()) {
        let mut worktree = "";
        let mut branch = "";
        for line in block.split('\0').filter(|l| !l.is_empty()) {
            if let Some(rest) = line.strip_prefix("worktree ") {
                worktree = rest;
            } else if let Some(rest) = line.strip_prefix("branch ") {
                branch = rest;
            }
        }
        if !branch.is_empty() && !worktree.is_empty() {
            map.entry(branch.to_string())
                .or_insert_with(|| worktree.to_string());
        }
    }
    map
}

#[derive(Clone, Debug)]
struct BranchRef {
    ref_name: String,
    oid: String,
    name: String,
    remote: String,
    current: bool,
    worktree: String,
    created_at: Option<String>,
    comparison: Value,
    local_comparison: Option<Value>,
}

/// Parses a `refs/heads/...@{iso-date}` line from `git reflog show --format=%gD`.
fn parse_reflog_entry(line: &str) -> Option<(&str, &str)> {
    let line = line.trim_end_matches('\r');
    let rest = line.strip_suffix('}')?;
    let sep = rest.rfind("@{")?;
    let ref_name = &rest[..sep];
    let date = &rest[sep + 2..];
    if !ref_name.starts_with("refs/heads/") || date.is_empty() {
        return None;
    }
    Some((ref_name, date))
}

/// Batches reflog creation-date walks to keep argv size and simultaneous reflog walks bounded.
fn populate_creation_dates(repo: &str, locals: &mut [BranchRef]) {
    let mut batch_indices: Vec<usize> = Vec::new();
    let mut batch_refs: Vec<String> = Vec::new();
    let mut bytes = 0usize;

    let flush = |indices: &mut Vec<usize>, refs: &mut Vec<String>, locals: &mut [BranchRef]| {
        if refs.is_empty() {
            return;
        }
        let mut args: Vec<&str> = vec![
            "reflog",
            "show",
            "--ignore-missing",
            "--no-show-signature",
            "--date=iso-strict",
            "--format=%gD",
            "--basic-regexp",
            "--grep-reflog=^branch: Created from ",
        ];
        args.extend(refs.iter().map(String::as_str));
        args.push("--");

        if let Ok(output) = git_text(repo, &args) {
            let index_by_ref: HashMap<&str, usize> = refs
                .iter()
                .zip(indices.iter())
                .map(|(r, &idx)| (r.as_str(), idx))
                .collect();
            for line in output.lines() {
                if let Some((ref_name, date)) = parse_reflog_entry(line) {
                    if let Some(&idx) = index_by_ref.get(ref_name) {
                        // Git walks newest first, even when entries from different refs interleave.
                        if locals[idx].created_at.is_none() {
                            locals[idx].created_at = Some(date.to_string());
                        }
                    }
                }
            }
        }
        indices.clear();
        refs.clear();
    };

    for idx in 0..locals.len() {
        let size = locals[idx].ref_name.len() + 1;
        if !batch_refs.is_empty() && (batch_refs.len() >= 128 || bytes + size > 12_000) {
            flush(&mut batch_indices, &mut batch_refs, locals);
            bytes = 0;
        }
        batch_indices.push(idx);
        batch_refs.push(locals[idx].ref_name.clone());
        bytes += size;
    }
    flush(&mut batch_indices, &mut batch_refs, locals);
}

fn compare_pair(
    repo: &str,
    left: &str,
    right: &str,
    counts: &mut HashMap<(String, String), (u64, u64)>,
) -> Value {
    if left == right {
        return json!({ "ahead": 0, "behind": 0 });
    }
    if let Some(&(ahead, behind)) = counts.get(&(left.to_string(), right.to_string())) {
        return json!({ "ahead": ahead, "behind": behind });
    }
    if let Some(&(ahead, behind)) = counts.get(&(right.to_string(), left.to_string())) {
        return json!({ "ahead": behind, "behind": ahead });
    }
    let spec = format!("{left}...{right}");
    match git_text(repo, &["rev-list", "--left-right", "--count", &spec]) {
        Ok(out) => {
            let nums: Vec<u64> = out
                .split_whitespace()
                .filter_map(|s| s.parse::<u64>().ok())
                .collect();
            if nums.len() == 2 {
                let (behind, ahead) = (nums[0], nums[1]);
                counts.insert((left.to_string(), right.to_string()), (ahead, behind));
                json!({ "ahead": ahead, "behind": behind })
            } else {
                json!({ "error": "无法比较提交" })
            }
        }
        Err(_) => json!({ "error": "无法比较提交" }),
    }
}

/// V1-compatible `listBranches`: returns `{ base, baseExists, baseOptions, branches }`.
pub(crate) fn list_branches(
    repo: &str,
    configured_branch: &str,
    requested_base: &str,
) -> Result<Value, String> {
    if requested_base.len() > 1024 {
        return Err("无效的对比基准。".into());
    }

    let output = git_text(
        repo,
        &[
            "for-each-ref",
            "--format=%(refname)%00%(objectname)%00%(symref)%00%(HEAD)",
            "refs/heads/",
            "refs/remotes/",
        ],
    )?;
    let remote_output = git_text(repo, &["remote"]).unwrap_or_default();
    let tree_output = git_text(repo, &["worktree", "list", "--porcelain", "-z"]).unwrap_or_default();
    let trees = parse_worktrees(&tree_output);

    let mut remote_names: Vec<String> = remote_output
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect();
    remote_names.sort_by(|a, b| b.len().cmp(&a.len()));

    let mut locals: Vec<BranchRef> = Vec::new();
    let mut remotes: Vec<BranchRef> = Vec::new();

    for line in output.lines().filter(|l| !l.is_empty()) {
        let p: Vec<&str> = line.split('\0').collect();
        if p.len() < 4 {
            continue;
        }
        let ref_name = p[0];
        let oid = p[1];
        let symref = p[2];
        let head = p[3];
        if !symref.is_empty() {
            continue;
        }
        let is_local = ref_name.starts_with("refs/heads/");
        let prefix_len = if is_local { 11 } else { 13 };
        if ref_name.len() <= prefix_len {
            continue;
        }
        let short = &ref_name[prefix_len..];
        let (remote, name) = if is_local {
            (String::new(), short.to_string())
        } else {
            let remote = remote_names
                .iter()
                .find(|r| short.starts_with(&format!("{r}/")))
                .cloned()
                .unwrap_or_else(|| short.split('/').next().unwrap_or("").to_string());
            let name = short
                .strip_prefix(&format!("{remote}/"))
                .unwrap_or("")
                .to_string();
            (remote, name)
        };
        if name.is_empty() {
            continue;
        }
        let worktree = if is_local {
            trees.get(ref_name).cloned().unwrap_or_default()
        } else {
            String::new()
        };
        let row = BranchRef {
            ref_name: ref_name.to_string(),
            oid: oid.to_string(),
            name,
            remote,
            current: head == "*",
            worktree,
            created_at: None,
            comparison: Value::Null,
            local_comparison: None,
        };
        if is_local {
            locals.push(row);
        } else {
            remotes.push(row);
        }
    }

    let default_branch = git_text(
        repo,
        &[
            "symbolic-ref",
            "--quiet",
            "--short",
            "refs/remotes/origin/HEAD",
        ],
    )
    .ok()
    .map(|s| s.trim().trim_start_matches("origin/").to_string())
    .unwrap_or_default();

    let first_local = locals.first().map(|r| r.name.as_str()).unwrap_or("");
    let local_names: HashSet<&str> = locals.iter().map(|r| r.name.as_str()).collect();
    let fallback = [
        default_branch.as_str(),
        "main",
        "master",
        configured_branch,
        first_local,
    ]
    .into_iter()
    .find(|name| !name.is_empty() && local_names.contains(*name))
    .unwrap_or("");

    let base_name: String = if !requested_base.is_empty() {
        requested_base.to_string()
    } else {
        fallback.to_string()
    };
    let base_oid = locals
        .iter()
        .find(|r| r.name == base_name)
        .map(|r| r.oid.clone());

    // Pre-compute ahead-behind counts in a single batch when supported by Git.
    let mut counts: HashMap<(String, String), (u64, u64)> = HashMap::new();
    if let Some(ref b_oid) = base_oid {
        let has_diff = locals.iter().chain(remotes.iter()).any(|r| r.oid != *b_oid);
        if has_diff {
            let fmt = format!("--format=%(objectname)%00%(ahead-behind:{b_oid})");
            if let Ok(deltas) = git_text(repo, &["for-each-ref", &fmt, "refs/heads/", "refs/remotes/"])
            {
                for line in deltas.lines() {
                    let Some((oid, ab)) = line.split_once('\0') else {
                        continue;
                    };
                    if oid.len() < 40 || !oid.bytes().all(|b| b.is_ascii_hexdigit()) {
                        continue;
                    }
                    let mut parts = ab.split_whitespace();
                    if let (Some(a), Some(b)) = (parts.next(), parts.next()) {
                        if let (Ok(ahead), Ok(behind)) = (a.parse::<u64>(), b.parse::<u64>()) {
                            counts.insert((b_oid.clone(), oid.to_string()), (ahead, behind));
                        }
                    }
                }
            }
        }
    }

    populate_creation_dates(repo, &mut locals);

    let local_oids: HashMap<String, String> = locals
        .iter()
        .map(|r| (r.name.clone(), r.oid.clone()))
        .collect();

    for row in &mut locals {
        row.comparison = match &base_oid {
            Some(b_oid) => compare_pair(repo, b_oid, &row.oid, &mut counts),
            None => json!({ "error": "基准分支不存在" }),
        };
    }
    for row in &mut remotes {
        row.comparison = match &base_oid {
            Some(b_oid) => compare_pair(repo, b_oid, &row.oid, &mut counts),
            None => json!({ "error": "基准分支不存在" }),
        };
        if let Some(l_oid) = local_oids.get(&row.name) {
            row.local_comparison = Some(compare_pair(repo, &row.oid, l_oid, &mut counts));
        }
    }

    // Group locals & remotes by branch name preserving encounter order.
    let mut group_order: Vec<String> = Vec::new();
    let mut group_map: HashMap<String, (Option<Value>, Vec<Value>)> = HashMap::new();

    for row in locals {
        let val = json!({
            "ref": row.ref_name,
            "name": row.name,
            "remote": "",
            "type": "local",
            "current": row.current,
            "worktree": row.worktree,
            "createdAt": row.created_at,
            "comparison": row.comparison,
        });
        if !group_map.contains_key(&row.name) {
            group_order.push(row.name.clone());
            group_map.insert(row.name.clone(), (None, Vec::new()));
        }
        if let Some(entry) = group_map.get_mut(&row.name) {
            entry.0 = Some(val);
        }
    }
    for row in remotes {
        let mut val = json!({
            "ref": row.ref_name,
            "name": row.name,
            "remote": row.remote,
            "type": "remote",
            "current": row.current,
            "comparison": row.comparison,
        });
        if let Some(lc) = row.local_comparison {
            val["localComparison"] = lc;
        }
        if !group_map.contains_key(&row.name) {
            group_order.push(row.name.clone());
            group_map.insert(row.name.clone(), (None, Vec::new()));
        }
        if let Some(entry) = group_map.get_mut(&row.name) {
            entry.1.push(val);
        }
    }

    let base_options: Vec<String> = group_order
        .iter()
        .filter(|name| group_map.get(*name).is_some_and(|(l, _)| l.is_some()))
        .cloned()
        .collect();
    let groups: Vec<Value> = group_order
        .into_iter()
        .filter_map(|name| {
            let (local, rems) = group_map.remove(&name)?;
            Some(json!({
                "name": name,
                "local": local.unwrap_or(Value::Null),
                "remotes": rems,
            }))
        })
        .collect();

    Ok(json!({
        "base": base_name,
        "baseExists": base_oid.is_some(),
        "baseOptions": base_options,
        "branches": groups,
    }))
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
struct IndexEntry {
    key: String,
    data: Value,
    #[serde(rename = "updatedAt")]
    updated_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

/// Persistent branch index mirroring V1 `electron/branch-index.cjs`.
pub(crate) struct BranchIndex {
    entries: HashMap<String, IndexEntry>,
}

impl BranchIndex {
    pub(crate) fn load(file: &Path) -> Self {
        let mut entries = HashMap::new();
        if let Ok(raw) = fs::read(file) {
            if let Ok(saved) = serde_json::from_slice::<Vec<IndexEntry>>(&raw) {
                for item in saved {
                    if !item.key.is_empty() && !item.data.is_null() {
                        entries.insert(item.key.clone(), item);
                    }
                }
            }
        }
        Self { entries }
    }

    fn key(repo: &str, configured_branch: &str, base: &str) -> String {
        json!([repo, configured_branch, base]).to_string()
    }

    fn save(&self, file: &Path) {
        let list: Vec<Value> = self
            .entries
            .values()
            .filter(|item| !item.data.is_null())
            .map(|item| {
                json!({
                    "key": item.key,
                    "data": item.data,
                    "updatedAt": item.updated_at,
                })
            })
            .collect();
        if let Ok(bytes) = serde_json::to_vec(&list) {
            let tmp = file.with_extension("json.tmp");
            if fs::write(&tmp, bytes).is_ok() {
                let _ = fs::rename(&tmp, file);
            }
        }
    }

    /// Returns `{ data, updatedAt, refreshing: false, error }` matching V1 UI expectations.
    pub(crate) fn query(
        &mut self,
        file: &Path,
        repo: &str,
        configured_branch: &str,
        base: &str,
        force: bool,
    ) -> Value {
        let id = Self::key(repo, configured_branch, base);
        let now = now_ms();
        if !force {
            if let Some(cached) = self.entries.get(&id) {
                if !cached.data.is_null() && now.saturating_sub(cached.updated_at) < INDEX_TTL_MS {
                    return json!({
                        "data": cached.data,
                        "updatedAt": cached.updated_at,
                        "refreshing": false,
                        "error": cached.error.as_deref().unwrap_or(""),
                    });
                }
            }
        }
        match list_branches(repo, configured_branch, base) {
            Ok(data) => {
                let entry = IndexEntry {
                    key: id.clone(),
                    data: data.clone(),
                    updated_at: now,
                    error: None,
                };
                self.entries.insert(id, entry);
                self.save(file);
                json!({
                    "data": data,
                    "updatedAt": now,
                    "refreshing": false,
                    "error": "",
                })
            }
            Err(_) => {
                let msg = "索引更新失败，请检查仓库是否可用。";
                if let Some(old) = self.entries.get_mut(&id) {
                    old.error = Some(msg.to_string());
                    json!({
                        "data": old.data,
                        "updatedAt": old.updated_at,
                        "refreshing": false,
                        "error": msg,
                    })
                } else {
                    json!({
                        "data": Value::Null,
                        "updatedAt": Value::Null,
                        "refreshing": false,
                        "error": msg,
                    })
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "gbm-branches-{name}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn git(dir: &Path, args: &[&str]) -> String {
        git_text(dir.to_str().unwrap(), args).unwrap().trim().to_string()
    }

    #[test]
    fn parses_worktrees_and_reflog_lines() {
        let wt = "worktree C:/repo\0HEAD abc\0branch refs/heads/main\0\0worktree C:/wt\0HEAD def\0branch refs/heads/feat/x\0\0";
        let map = parse_worktrees(wt);
        assert_eq!(map.get("refs/heads/main").map(String::as_str), Some("C:/repo"));
        assert_eq!(map.get("refs/heads/feat/x").map(String::as_str), Some("C:/wt"));

        assert_eq!(
            parse_reflog_entry("refs/heads/feature/中文@{2024-01-02T10:30:00+08:00}"),
            Some(("refs/heads/feature/中文", "2024-01-02T10:30:00+08:00"))
        );
        assert_eq!(parse_reflog_entry("refs/remotes/origin/main@{2024-01-02}"), None);
    }

    #[test]
    fn lists_groups_compares_and_handles_missing_base() {
        let dir = temp_dir("groups");
        git(&dir, &["init", "-b", "main"]);
        git(&dir, &["config", "user.name", "Test"]);
        git(&dir, &["config", "user.email", "test@example.com"]);
        git(&dir, &["remote", "add", "origin", "https://example.com/a"]);
        git(&dir, &["remote", "add", "other", "https://example.com/b"]);

        fs::write(dir.join("file"), "initial").unwrap();
        git(&dir, &["add", "file"]);
        git(&dir, &["commit", "-m", "initial"]);
        let initial = git(&dir, &["rev-parse", "HEAD"]);

        git(&dir, &["checkout", "-b", "feature/topic"]);
        fs::write(dir.join("feature"), "x").unwrap();
        git(&dir, &["add", "feature"]);
        git(&dir, &["commit", "-m", "feature"]);
        let feature = git(&dir, &["rev-parse", "HEAD"]);

        git(&dir, &["checkout", "main"]);
        fs::write(dir.join("main"), "x").unwrap();
        git(&dir, &["add", "main"]);
        git(&dir, &["commit", "-m", "main"]);

        git(&dir, &["update-ref", "refs/remotes/origin/feature/topic", &initial]);
        git(&dir, &["update-ref", "refs/remotes/other/feature/topic", &feature]);
        git(&dir, &["update-ref", "refs/remotes/origin/remote-only", &initial]);
        git(&dir, &["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);

        let data = list_branches(dir.to_str().unwrap(), "feature/topic", "").unwrap();
        assert_eq!(data["base"], "main");
        assert_eq!(data["baseExists"], true);
        assert_eq!(data["branches"].as_array().unwrap().len(), 3);

        let branches = data["branches"].as_array().unwrap();
        let main = branches.iter().find(|b| b["name"] == "main").unwrap();
        assert_eq!(main["local"]["comparison"], json!({"ahead": 0, "behind": 0}));
        assert_eq!(main["local"]["current"], true);
        assert!(!main["local"]["worktree"].as_str().unwrap().is_empty());

        let feat = branches.iter().find(|b| b["name"] == "feature/topic").unwrap();
        assert_eq!(feat["remotes"].as_array().unwrap().len(), 2);
        assert_eq!(feat["local"]["comparison"], json!({"ahead": 1, "behind": 1}));
        assert!(feat["local"]["createdAt"].as_str().is_some());

        let origin_r = feat["remotes"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["remote"] == "origin")
            .unwrap();
        assert_eq!(origin_r["localComparison"], json!({"ahead": 1, "behind": 0}));

        let other_r = feat["remotes"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["remote"] == "other")
            .unwrap();
        assert_eq!(other_r["localComparison"], json!({"ahead": 0, "behind": 0}));

        let remote_only = branches.iter().find(|b| b["name"] == "remote-only").unwrap();
        assert!(remote_only["local"].is_null());

        let missing = list_branches(dir.to_str().unwrap(), "main", "missing").unwrap();
        assert_eq!(missing["baseExists"], false);
        assert_eq!(
            missing["branches"][0]["local"]["comparison"]["error"]
                .as_str()
                .or_else(|| missing["branches"][0]["remotes"][0]["comparison"]["error"].as_str()),
            Some("基准分支不存在")
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn branch_index_caches_persists_and_retains_on_failure() {
        let dir = temp_dir("index");
        let repo = dir.join("repo");
        fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["config", "user.name", "Test"]);
        git(&repo, &["config", "user.email", "test@example.com"]);
        fs::write(repo.join("a"), "1").unwrap();
        git(&repo, &["add", "a"]);
        git(&repo, &["commit", "-m", "init"]);

        let file = dir.join("branch-index.json");
        let mut idx = BranchIndex::load(&file);
        let first = idx.query(&file, repo.to_str().unwrap(), "main", "", true);
        assert_eq!(first["data"]["base"], "main");
        assert_eq!(first["refreshing"], false);
        assert_eq!(first["error"], "");
        assert!(first["updatedAt"].as_u64().is_some());

        let loaded = BranchIndex::load(&file);
        let mut loaded = loaded;
        let cached = loaded.query(&file, repo.to_str().unwrap(), "main", "", false);
        assert_eq!(cached["updatedAt"], first["updatedAt"]);

        // Remove repo so refresh fails; cached data should be retained.
        let _ = fs::remove_dir_all(&repo);
        let failed = loaded.query(&file, repo.to_str().unwrap(), "main", "", true);
        assert_eq!(failed["data"]["base"], "main");
        assert!(failed["error"].as_str().unwrap().contains("失败"));

        let _ = fs::remove_dir_all(&dir);
    }
}
