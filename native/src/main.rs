mod branches;
mod changes;
mod cleanup;
mod extras;

use fs2::FileExt;
use harness_native_plugin::{run, Handler, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    env, fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

const ID: &str = "git-branch-manager";
const HISTORY_LIMIT: usize = 100;
/// lastChecked-only changes are flushed to disk at most this often.
const LAST_CHECKED_FLUSH_MS: u64 = 5 * 60_000;
/// Upper bound of the failure backoff delay.
const BACKOFF_CAP_MS: u64 = 60 * 60_000;

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
struct Repo {
    path: String,
    #[serde(default)]
    branch: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    upstream: String,
    #[serde(default = "default_minutes")]
    minutes: u32,
    #[serde(default)]
    enabled: bool,
    #[serde(default, rename = "allowDirtySync", skip_serializing_if = "std::ops::Not::not")]
    allow_dirty_sync: bool,
    #[serde(default, rename = "cleanupEnabled")]
    cleanup_enabled: bool,
    #[serde(default, rename = "logoPath")]
    logo_path: Option<String>,
}
fn default_minutes() -> u32 {
    15
}
#[derive(Clone, Debug, Serialize, Deserialize, Default)]
struct Settings {
    #[serde(default)]
    repos: Vec<Repo>,
    /// Legacy location of the activity log. Only read (for migration), never written:
    /// the log now lives in `history.json`.
    #[serde(default, skip_serializing)]
    history: Vec<Value>,
    #[serde(default)]
    updates: Value,
}

/// Activity log + per-repo "last checked" timestamps, persisted in `history.json`.
#[derive(Clone, Debug, Serialize, Deserialize, Default)]
struct HistoryStore {
    #[serde(default)]
    history: Vec<Value>,
    #[serde(default, rename = "lastChecked")]
    last_checked: HashMap<String, u64>,
    /// The log changed: write on the next save.
    #[serde(skip)]
    dirty: bool,
    /// Only a lastChecked timestamp changed: write lazily.
    #[serde(skip)]
    soft_dirty: bool,
    #[serde(skip)]
    last_flush: u64,
}

impl HistoryStore {
    fn add(&mut self, repo: &str, message: &str, now: u64) {
        self.history.insert(
            0,
            json!({"repo": repo, "message": message, "time": now}),
        );
        self.history.truncate(HISTORY_LIMIT);
        self.dirty = true;
    }
    /// Record the outcome of a sync check. The repo's `lastChecked` is always refreshed;
    /// a history entry is added only when the message differs from the repo's latest entry
    /// (an unchanged "up to date" / "behind N, not merged" / identical failure adds nothing).
    /// Returns whether an entry was added.
    fn record_result(&mut self, repo: &str, message: &str, now: u64) -> bool {
        self.last_checked.insert(repo.to_string(), now);
        self.soft_dirty = true;
        let previous = self
            .history
            .iter()
            .find(|e| e.get("repo").and_then(Value::as_str) == Some(repo))
            .and_then(|e| e.get("message").and_then(Value::as_str));
        if previous == Some(message) {
            return false;
        }
        self.add(repo, message, now);
        true
    }
    /// Merge entries from the legacy settings.json log without losing or duplicating any.
    fn merge_legacy(&mut self, legacy: Vec<Value>) {
        if legacy.is_empty() {
            return;
        }
        for entry in legacy {
            if !self.history.contains(&entry) {
                self.history.push(entry);
            }
        }
        self.history
            .sort_by_key(|e| std::cmp::Reverse(e.get("time").and_then(Value::as_u64).unwrap_or(0)));
        self.history.truncate(HISTORY_LIMIT);
        self.dirty = true;
    }
    /// Write if needed. `force` ignores the lastChecked throttle.
    fn flush(&mut self, file: &Path, now: u64, force: bool) -> Result<bool> {
        let due = self.soft_dirty && (force || now.saturating_sub(self.last_flush) >= LAST_CHECKED_FLUSH_MS);
        if !self.dirty && !due {
            return Ok(false);
        }
        atomic_write(file, &*self)?;
        self.dirty = false;
        self.soft_dirty = false;
        self.last_flush = now;
        Ok(true)
    }
}

#[derive(Clone, Debug, Default)]
struct FailState {
    count: u32,
    next_retry: u64,
}

/// Per-repo consecutive failure tracking (in memory).
#[derive(Clone, Debug, Default)]
struct Backoff {
    repos: HashMap<String, FailState>,
}

fn path_hash(s: &str) -> u64 {
    // FNV-1a: stable per-repo jitter so several failing repos never retry in lockstep.
    let mut h: u64 = 0xcbf29ce484222325;
    for b in s.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

/// Delay after `count` consecutive failures: interval * 2^count, capped at 1 h, then shortened by up to 20%
/// by a per-repo jitter (so the cap never makes every repo retry at the same instant).
fn backoff_delay_ms(count: u32, minutes: u32, repo: &str) -> u64 {
    let base = u64::from(minutes.max(1)) * 60_000;
    let raw = base
        .saturating_mul(1u64 << count.min(20))
        .min(BACKOFF_CAP_MS);
    raw - path_hash(repo) % (raw / 5 + 1)
}

impl Backoff {
    fn failure(&mut self, repo: &str, minutes: u32, now: u64) {
        let state = self.repos.entry(repo.to_string()).or_default();
        state.count = state.count.saturating_add(1);
        state.next_retry = now + backoff_delay_ms(state.count, minutes, repo);
    }
    fn success(&mut self, repo: &str) {
        self.repos.remove(repo);
    }
    /// Milliseconds left before a scheduled run may retry, if the repo is backing off.
    fn remaining(&self, repo: &str, now: u64) -> Option<u64> {
        self.repos
            .get(repo)
            .and_then(|s| s.next_retry.checked_sub(now))
            .filter(|ms| *ms > 0)
    }
}

struct Service {
    dir: PathBuf,
    settings: Settings,
    store: HistoryStore,
    backoff: Backoff,
    /// Serialized settings as last written/read; used to skip identical writes.
    saved_settings: String,
    scans: std::collections::HashMap<String, Value>,
    tasks: std::collections::HashMap<String, Value>,
    branch_index: branches::BranchIndex,
}

impl Service {
    fn now_ms() -> u64 {
        use std::time::{SystemTime, UNIX_EPOCH};
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64
    }
    fn task_summaries(&self) -> Vec<Value> {
        let mut tasks: Vec<_> = self.tasks.values().collect();
        tasks.sort_by_key(|task| std::cmp::Reverse(task["startedAt"].as_u64()));
        tasks.into_iter().take(100).map(|task| {
            let remote = task["items"].as_array().is_some_and(|items| {
                items.iter().any(|item| item["scope"] == "remote")
            });
            json!({
                "id": task["id"], "repo": task["repo"],
                "started": task["startedAt"], "ended": task["endedAt"],
                "processed": task["total"], "total": task["total"],
                "done": task["succeeded"], "failed": task["failed"],
                "skipped": 0, "remote": remote
            })
        }).collect()
    }
    fn state_payload(&self) -> Value {
        let mut jobs = serde_json::Map::new();
        for r in &self.settings.repos {
            let mut job = json!({"running": r.enabled, "busy": false});
            if let Some(t) = self.store.last_checked.get(&r.path) {
                job["lastChecked"] = json!(t);
            }
            if let Some(f) = self.backoff.repos.get(&r.path).filter(|f| f.count > 0) {
                job["failures"] = json!(f.count);
                job["nextRetryAt"] = json!(f.next_retry);
            }
            if let Some(scan) = self.scans.get(&r.path) {
                job["cleanup"] = scan.clone();
            }
            jobs.insert(r.path.clone(), job);
        }
        json!({
            "repos": self.settings.repos,
            "history": self.store.history,
            "jobs": jobs,
            "tasks": self.task_summaries(),
        })
    }
    fn push_history(&mut self, repo: &str, message: impl Into<String>) {
        self.store.add(repo, &message.into(), Self::now_ms());
    }
    fn new() -> Result<Self> {
        let root = env::var_os("HMCK_V2_ROOT")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."));
        Self::open(root.join(ID))
    }
    /// Load settings.json and history.json from `dir`, migrating a legacy `history` array
    /// out of settings.json (history.json is written first, so a crash cannot lose entries).
    fn open(dir: PathBuf) -> Result<Self> {
        fs::create_dir_all(&dir).map_err(err)?;
        let file = dir.join("settings.json");
        let history_file = dir.join("history.json");
        let mut settings: Settings = match fs::read(&file) {
            Ok(data) => serde_json::from_slice(&data).map_err(err)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Settings::default(),
            Err(e) => return Err(err(e)),
        };
        let mut store = match fs::read(&history_file) {
            Ok(data) => match serde_json::from_slice::<HistoryStore>(&data) {
                Ok(store) => store,
                Err(_) => {
                    // Keep the unreadable file for inspection instead of silently overwriting it.
                    let _ = fs::rename(&history_file, dir.join("history.json.bad"));
                    HistoryStore::default()
                }
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => HistoryStore::default(),
            Err(e) => return Err(err(e)),
        };
        let legacy = std::mem::take(&mut settings.history);
        let migrated = !legacy.is_empty();
        store.merge_legacy(legacy);
        store.flush(&history_file, Self::now_ms(), true)?;
        let branch_index = branches::BranchIndex::load(&dir.join("branch-index.json"));
        let mut service = Self {
            dir,
            settings,
            store,
            backoff: Backoff::default(),
            saved_settings: String::new(),
            scans: HashMap::new(),
            tasks: HashMap::new(),
            branch_index,
        };
        if migrated || !file.exists() {
            // Rewrites settings.json without the legacy history (or creates it).
            service.save()?;
        } else {
            service.saved_settings = service.settings_json()?;
        }
        Ok(service)
    }
    fn settings_json(&self) -> Result<String> {
        serde_json::to_string_pretty(&self.settings).map_err(err)
    }
    /// Persist settings.json only when its content changed. Returns whether it was written.
    fn save_settings(&mut self) -> Result<bool> {
        let json = self.settings_json()?;
        if json == self.saved_settings {
            return Ok(false);
        }
        atomic_write_bytes(&self.dir.join("settings.json"), json.as_bytes())?;
        self.saved_settings = json;
        Ok(true)
    }
    fn save(&mut self) -> Result<()> {
        self.save_settings()?;
        self.store
            .flush(&self.dir.join("history.json"), Self::now_ms(), false)?;
        Ok(())
    }
    fn repo(&self, folder: &str) -> Result<Repo> {
        self.settings
            .repos
            .iter()
            .find(|r| same_path(&r.path, folder))
            .cloned()
            .ok_or_else(|| "找不到该仓库。".into())
    }
    fn command(&self, folder: &str, args: &[&str], bytes: bool) -> Result<Vec<u8>> {
        let mut c = Command::new("git");
        c.arg("-C")
            .arg(folder)
            .args(args)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GCM_INTERACTIVE", "Never")
            .env("GIT_NO_LAZY_FETCH", "1")
            .stdin(Stdio::null())
            .stderr(Stdio::piped())
            .stdout(Stdio::piped());
        if args.first() == Some(&"merge") {
            c.env("LC_ALL", "C");
        }
        let out = c.output().map_err(err)?;
        if !out.status.success() {
            let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(if msg.is_empty() {
                format!("Git 命令失败（{}）", out.status)
            } else {
                msg
            });
        }
        Ok(if bytes { out.stdout } else { out.stdout })
    }
    fn text(&self, folder: &str, args: &[&str]) -> Result<String> {
        Ok(String::from_utf8(self.command(folder, args, false)?)
            .map_err(err)?
            .trim()
            .to_string())
    }
    fn root(&self, folder: &str) -> Result<String> {
        self.text(
            folder,
            &["rev-parse", "--path-format=absolute", "--show-toplevel"],
        )
    }
    fn remote_branches(&self, root: &str) -> Result<(Vec<String>, Vec<String>)> {
        let remotes = lines(&self.text(root, &["remote"])?);
        let refs = self.text(
            root,
            &[
                "for-each-ref",
                "--format=%(refname:lstrip=2)%00%(symref)",
                "refs/remotes/",
            ],
        )?;
        let branches = refs
            .lines()
            .filter_map(|row| {
                let (name, symbolic) = row.split_once('\0')?;
                (symbolic.is_empty() && split_upstream(&remotes, name).is_some())
                    .then(|| name.to_string())
            })
            .collect();
        Ok((remotes, branches))
    }
    fn inspect(&self, folder: &str) -> Result<Value> {
        let root = self.root(folder)?;
        let branches = lines(&self.text(
            &root,
            &[
                "for-each-ref",
                "--format=%(refname:lstrip=2)",
                "refs/heads/",
            ],
        )?);
        if branches.is_empty() {
            return Err("仓库没有可用的本地分支。".into());
        };
        let current = self.text(&root, &["branch", "--show-current"])?;
        let (remotes, remote_branches) = self.remote_branches(&root)?;
        let upstreams: HashMap<_, _> = branches
            .iter()
            .filter_map(|branch| {
                default_upstream(&remotes, &remote_branches, branch).map(|source| (branch, source))
            })
            .collect();
        let default = self
            .text(
                &root,
                &[
                    "symbolic-ref",
                    "--quiet",
                    "--short",
                    "refs/remotes/origin/HEAD",
                ],
            )
            .unwrap_or_default();
        Ok(
            json!({"root":root,"branches":branches,"defaultBranch":default.trim_start_matches("origin/"),
            "currentBranch":current,"remoteBranches":remote_branches,"syncUpstreams":upstreams}),
        )
    }
    fn branch_rows(&self, folder: &str, base: &str) -> Result<Value> {
        let root = self.root(folder)?;
        let configured = self
            .settings
            .repos
            .iter()
            .find(|r| same_path(&r.path, &root))
            .map(|r| r.branch.as_str())
            .unwrap_or("");
        branches::list_branches(&root, configured, base)
    }
    fn worktrees(&self, folder: &str) -> Result<Value> {
        let root = self.root(folder)?;
        let raw = self.text(&root, &["worktree", "list", "--porcelain"])?;
        let mut rows = Vec::new();
        let mut cur = serde_json::Map::new();
        for line in raw.lines() {
            if line.is_empty() {
                if !cur.is_empty() {
                    rows.push(Value::Object(std::mem::take(&mut cur)));
                }
                continue;
            }
            let mut p = line.splitn(2, ' ');
            let k = p.next().unwrap();
            let v = p.next().unwrap_or("true");
            cur.insert(k.to_string(), Value::String(v.to_string()));
        }
        if !cur.is_empty() {
            rows.push(Value::Object(cur));
        }
        Ok(Value::Array(rows))
    }
    fn handle(&mut self, method: &str, args: &[Value]) -> Result<Value> {
        match method {
            "initial" => Ok(json!({
                "config": self.settings,
                "state": self.state_payload(),
                "platform": "windows"
            })),
            "state" => Ok(self.state_payload()),
            "inspect" => self.inspect(arg(args, 0)?),
            "branches" => {
                let folder = arg(args, 0)?;
                let base = args.get(1).and_then(Value::as_str).unwrap_or("");
                let force = args.get(2).and_then(Value::as_bool).unwrap_or(false);
                let root = self.root(folder)?;
                let configured = self
                    .settings
                    .repos
                    .iter()
                    .find(|r| same_path(&r.path, &root))
                    .map(|r| r.branch.clone())
                    .unwrap_or_default();
                let index_file = self.dir.join("branch-index.json");
                Ok(self
                    .branch_index
                    .query(&index_file, &root, &configured, base, force))
            }
            "terminal-query" => {
                let f = arg(args, 0)?;
                match args.get(1).and_then(Value::as_str).unwrap_or("") {
                    "branches" => self.branch_rows(f, ""),
                    "changes" => self.changes(f),
                    "worktrees" => self.worktrees(f),
                    _ => Err("未知查询".into()),
                }
            }
            "changes" => self.changes(arg(args, 0)?),
            "configure" => {
                let v = args.get(0).ok_or("配置缺失")?;
                let folder = v
                    .get("path")
                    .and_then(Value::as_str)
                    .ok_or("仓库路径缺失")?;
                let previous = self.repo(folder)?;
                let mut repo = previous.clone();
                let info = self.inspect(&repo.path)?;
                if let Some(branch) = v.get("branch") {
                    let branch = branch
                        .as_str()
                        .filter(|name| {
                            info["branches"]
                                .as_array()
                                .is_some_and(|rows| rows.iter().any(|row| row == *name))
                        })
                        .ok_or("请选择有效的本地分支。")?;
                    if repo.branch != branch {
                        repo.branch = branch.into();
                        repo.upstream.clear();
                    }
                }
                if let Some(upstream) = v.get("upstream") {
                    let upstream = upstream
                        .as_str()
                        .filter(|name| {
                            name.is_empty()
                                || *name == previous.upstream
                                || info["remoteBranches"]
                                    .as_array()
                                    .is_some_and(|rows| rows.iter().any(|row| row == *name))
                        })
                        .ok_or("请选择有效的远程分支。")?;
                    repo.upstream = upstream.into();
                }
                if let Some(value) = v.get("allowDirtySync") {
                    repo.allow_dirty_sync = value.as_bool().ok_or("无冲突同步设置无效。")?;
                }
                if let Some(minutes) = v.get("minutes") {
                    repo.minutes = minutes
                        .as_u64()
                        .filter(|m| (1..=1440).contains(m))
                        .ok_or("检查间隔须为 1–1440 分钟。")?
                        as u32;
                }
                if previous.enabled
                    && (previous.branch != repo.branch
                        || previous.upstream != repo.upstream
                        || previous.minutes != repo.minutes
                        || previous.allow_dirty_sync != repo.allow_dirty_sync)
                {
                    return Err("请先停止此仓库的同步。".into());
                }
                let index = self
                    .settings
                    .repos
                    .iter()
                    .position(|r| same_path(&r.path, folder))
                    .unwrap();
                self.settings.repos[index] = repo.clone();
                if let Err(error) = self.save_settings() {
                    self.settings.repos[index] = previous;
                    return Err(error);
                }
                Ok(json!(repo))
            }
            "toggle" | "cleanup-toggle" => {
                let f = arg(args, 0)?;
                let mut changed = None;
                for r in &mut self.settings.repos {
                    if same_path(&r.path, f) {
                        if method == "toggle" {
                            r.enabled = !r.enabled
                        } else {
                            r.cleanup_enabled =
                                args.get(1).and_then(Value::as_bool).unwrap_or(false)
                        }
                        changed = Some(r.clone());
                        break;
                    }
                }
                let value = changed.ok_or_else(|| "找不到该仓库。".to_string())?;
                if method == "toggle" {
                    let msg = if value.enabled {
                        format!("已开始定时同步（每 {} 分钟）", value.minutes.max(1))
                    } else {
                        "已停止定时同步".to_string()
                    };
                    self.push_history(&value.path, msg);
                    self.save()?;
                    return Ok(self.state_payload());
                }
                self.save()?;
                Ok(json!(value))
            }
            "remove" => {
                let f = arg(args, 0)?;
                let n = self.settings.repos.len();
                self.settings.repos.retain(|r| !same_path(&r.path, f));
                if n == self.settings.repos.len() {
                    return Err("找不到该仓库。".into());
                }
                self.save()?;
                Ok(json!({"repos": self.settings.repos}))
            }
            "git.import" => {
                let rows = args
                    .get(0)
                    .and_then(Value::as_array)
                    .ok_or("旧版仓库列表无效")?;
                let mut added = 0;
                for row in rows {
                    let path = row
                        .get("path")
                        .and_then(Value::as_str)
                        .ok_or("仓库信息无效，未导入")?;
                    if self.settings.repos.iter().any(|r| same_path(&r.path, path)) {
                        continue;
                    }
                    let repo = Repo {
                        path: path.into(),
                        branch: row
                            .get("branch")
                            .and_then(Value::as_str)
                            .unwrap_or("main")
                            .into(),
                        minutes: row.get("minutes").and_then(Value::as_u64).unwrap_or(15) as u32,
                        upstream: String::new(),
                        enabled: false,
                        allow_dirty_sync: false,
                        cleanup_enabled: false,
                        logo_path: row
                            .get("logoPath")
                            .and_then(Value::as_str)
                            .map(String::from),
                    };
                    self.settings.repos.push(repo);
                    added += 1
                }
                if added > 0 {
                    self.save()?
                }
                Ok(json!(added))
            }
            "cleanup-review" | "cleanup-scan-v2" => {
                let projects = args
                    .get(0)
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let mut out = Vec::new();
                for p in projects {
                    if let Some(f) = p.as_str() {
                        if let Ok(root) = self.root(f) {
                            let b = self.branch_rows(&root, "")?;
                            out.push(json!({"path":root,"status":"known","branches":b["branches"]}))
                        }
                    }
                }
                Ok(json!(out))
            }
            "cleanup-refresh" => {
                let f = arg(args, 0)?;
                let repo = self.repo(f)?;
                let root = self.root(&repo.path)?;
                let scan = cleanup::build_cleanup_scan(&root, &repo.branch)?;
                self.scans.insert(repo.path.clone(), scan);
                Ok(self.state_payload())
            }
            "cleanup-confirm" => {
                let f = arg(args, 0)?;
                let ids: Vec<String> = args
                    .get(1)
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .map(String::from)
                            .collect()
                    })
                    .unwrap_or_default();
                let include_remote = args.get(3).and_then(Value::as_bool).unwrap_or(false);
                let repo = self.repo(f)?;
                let root = self.root(&repo.path)?;
                let scan = self
                    .scans
                    .get(&repo.path)
                    .cloned()
                    .unwrap_or_else(|| cleanup::build_cleanup_scan(&root, &repo.branch).unwrap_or(json!({})));
                let candidates = scan
                    .get("candidates")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let mut items = Vec::new();
                let mut ok_count = 0usize;
                let mut fail_count = 0usize;
                for c in candidates {
                    let cid = c.get("id").and_then(Value::as_str).unwrap_or("");
                    if !ids.iter().any(|x| x == cid) {
                        continue;
                    }
                    let name = c.get("name").and_then(Value::as_str).unwrap_or("");
                    if c.get("local").is_some_and(|v| !v.is_null()) {
                        match cleanup::git_run(&root, &["branch", "-d", name]) {
                            Ok(_) => {
                                ok_count += 1;
                                items.push(json!({"name": name, "scope": "local", "status": "done", "message": "已删除本地分支"}));
                            }
                            Err(e) => {
                                fail_count += 1;
                                items.push(json!({"name": name, "scope": "local", "status": "failed", "message": e}));
                                continue;
                            }
                        }
                    }
                    if include_remote {
                        if let Some(rems) = c.get("remotes").and_then(Value::as_array) {
                            for rem in rems {
                                let rn = rem.get("remote").and_then(Value::as_str).unwrap_or("");
                                if rn.is_empty() {
                                    continue;
                                }
                                match cleanup::git_run(&root, &["push", rn, "--delete", name]) {
                                    Ok(_) => {
                                        ok_count += 1;
                                        items.push(json!({"name": format!("{rn}/{name}"), "scope": "remote", "status": "done", "message": "已删除远端分支"}));
                                    }
                                    Err(e) => {
                                        fail_count += 1;
                                        items.push(json!({"name": format!("{rn}/{name}"), "scope": "remote", "status": "failed", "message": e}));
                                    }
                                }
                            }
                        }
                    }
                }
                let ts = cleanup::now_ms();
                let task_id = format!("cleanup-{ts}");
                let status = if fail_count == 0 {
                    "done"
                } else if ok_count == 0 {
                    "failed"
                } else {
                    "partial"
                };
                let task = json!({
                    "id": task_id,
                    "title": "分支清理",
                    "repo": root,
                    "status": status,
                    "startedAt": ts,
                    "endedAt": cleanup::now_ms(),
                    "ended": true,
                    "succeeded": ok_count,
                    "failed": fail_count,
                    "total": ok_count + fail_count,
                    "items": items,
                });
                self.tasks.insert(task_id.clone(), task);
                self.scans.remove(&repo.path);
                self.push_history(
                    &repo.path,
                    format!("分支清理完成：成功 {ok_count} 项，失败 {fail_count} 项"),
                );
                let _ = self.save();
                Ok(json!(task_id))
            }
            "cleanup-log" => {
                let id = arg(args, 0)?;
                self.tasks
                    .get(id)
                    .cloned()
                    .ok_or_else(|| "找不到该清理任务记录。".into())
            }
            "cleanup-copy" => {
                let id = arg(args, 0)?;
                let index = args.get(1).and_then(Value::as_u64).map(|i| i as usize);
                let task = self
                    .tasks
                    .get(id)
                    .ok_or_else(|| "找不到该清理任务记录。".to_string())?;
                cleanup::copy_text_to_clipboard(&cleanup::failure_log(task, index)?)?;
                Ok(json!(true))
            }
            "open-project" => {
                // args: [repo, folder (repo or worktree), target]
                let repo = arg(args, 0)?;
                let folder = args
                    .get(1)
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or(repo);
                let target = args.get(2).and_then(Value::as_str).unwrap_or("files");
                extras::open_folder_target(folder, target)?;
                Ok(json!(true))
            }
            "cleanup-report-copy" => {
                let id = arg(args, 0)?;
                let task = self
                    .tasks
                    .get(id)
                    .ok_or_else(|| "找不到该清理任务记录。".to_string())?;
                cleanup::copy_text_to_clipboard(&cleanup::format_task_report(task))?;
                Ok(json!(true))
            }
            "cleanup-plan-v2" => {
                let projects_arg = args
                    .get(0)
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let scope = args.get(2).and_then(Value::as_str).unwrap_or("local");
                let mut projects = Vec::new();
                let mut candidates = Vec::new();
                for p in projects_arg {
                    let Some(f) = p.as_str() else { continue };
                    match self.root(f).and_then(|root| {
                        let base_hint = self
                            .settings
                            .repos
                            .iter()
                            .find(|r| same_path(&r.path, &root))
                            .map(|r| r.branch.clone())
                            .unwrap_or_default();
                        let scan = cleanup::build_cleanup_scan(&root, &base_hint)?;
                        Ok((root, scan))
                    }) {
                        Ok((root, scan)) => {
                            let base = scan.get("base").and_then(Value::as_str).unwrap_or("");
                            let base_oid = scan.get("baseOid").and_then(Value::as_str).unwrap_or("");
                            projects.push(json!({
                                "path": root,
                                "status": "known",
                                "defaultBranch": base,
                                "baseOid": base_oid,
                                "remoteChecks": scan.get("remotes").cloned().unwrap_or(json!([])),
                                "pullRequests": { "status": "not_requested", "items": [], "checks": [] },
                                "worktrees": [],
                            }));
                            if let Some(cands) = scan.get("candidates").and_then(Value::as_array) {
                                for c in cands {
                                    let name = c.get("name").and_then(Value::as_str).unwrap_or("");
                                    let oid = c.get("oid").and_then(Value::as_str).unwrap_or("");
                                    let mut steps = Vec::new();
                                    if scope != "remote" {
                                        steps.push(json!({ "kind": "local" }));
                                    }
                                    if scope != "local" {
                                        if let Some(rems) = c.get("remotes").and_then(Value::as_array) {
                                            for rem in rems {
                                                if let Some(rn) = rem.get("remote").and_then(Value::as_str) {
                                                    steps.push(json!({ "kind": "remote", "remote": rn }));
                                                }
                                            }
                                        }
                                    }
                                    if steps.is_empty() {
                                        continue;
                                    }
                                    let blockers: Vec<&str> = if c
                                        .pointer("/local/deletion/status")
                                        .and_then(Value::as_str)
                                        == Some("blocked")
                                    {
                                        vec!["存在关联工作树，默认保留"]
                                    } else {
                                        vec![]
                                    };
                                    candidates.push(json!({
                                        "id": format!("{root}::branch:{name}"),
                                        "project": root,
                                        "name": name,
                                        "referenceOid": oid,
                                        "baseOid": base_oid,
                                        "recommendation": format!("已合入 {base}"),
                                        "steps": steps,
                                        "blockers": blockers,
                                        "risk": [],
                                        "local": c.get("local").cloned().unwrap_or(Value::Null),
                                    }));
                                }
                            }
                        }
                        Err(e) => {
                            projects.push(json!({
                                "path": f,
                                "status": "unknown",
                                "error": e,
                                "worktrees": [],
                            }));
                        }
                    }
                }
                Ok(json!({
                    "discovery": { "truncated": false, "errors": [], "skipped": [] },
                    "warnings": [],
                    "independentClones": [],
                    "projects": projects,
                    "candidates": candidates,
                }))
            }
            "cleanup-execute-v2" => {
                let plan = args.get(0).ok_or("清理计划缺失")?;
                let opts = args.get(1).unwrap_or(&Value::Null);
                let selected: Vec<String> = opts
                    .get("ids")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .map(String::from)
                            .collect()
                    })
                    .unwrap_or_default();
                let remotes_allowed: Vec<String> = opts
                    .get("remotes")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .map(String::from)
                            .collect()
                    })
                    .unwrap_or_default();
                let candidates = plan
                    .get("candidates")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let mut items = Vec::new();
                let mut ok_count = 0usize;
                let mut fail_count = 0usize;
                for c in candidates {
                    let cid = c.get("id").and_then(Value::as_str).unwrap_or("");
                    if !selected.iter().any(|x| x == cid) {
                        continue;
                    }
                    let root = c.get("project").and_then(Value::as_str).unwrap_or("");
                    let name = c.get("name").and_then(Value::as_str).unwrap_or("");
                    let steps = c
                        .get("steps")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    let mut local_failed = false;
                    for step in &steps {
                        if step.get("kind").and_then(Value::as_str) == Some("local") {
                            match cleanup::git_run(root, &["branch", "-d", name]) {
                                Ok(_) => {
                                    ok_count += 1;
                                    items.push(json!({"name": format!("{root} · {name}"), "scope": "local", "status": "done", "message": "已删除本地分支"}));
                                }
                                Err(e) => {
                                    fail_count += 1;
                                    local_failed = true;
                                    items.push(json!({"name": format!("{root} · {name}"), "scope": "local", "status": "failed", "message": e}));
                                }
                            }
                        }
                    }
                    if local_failed {
                        continue;
                    }
                    for step in &steps {
                        if step.get("kind").and_then(Value::as_str) == Some("remote") {
                            let rn = step.get("remote").and_then(Value::as_str).unwrap_or("");
                            if rn.is_empty() || !remotes_allowed.iter().any(|x| x == rn) {
                                continue;
                            }
                            match cleanup::git_run(root, &["push", rn, "--delete", name]) {
                                Ok(_) => {
                                    ok_count += 1;
                                    items.push(json!({"name": format!("{root} · {rn}/{name}"), "scope": "remote", "status": "done", "message": "已删除远端分支"}));
                                }
                                Err(e) => {
                                    fail_count += 1;
                                    items.push(json!({"name": format!("{root} · {rn}/{name}"), "scope": "remote", "status": "failed", "message": e}));
                                }
                            }
                        }
                    }
                }
                let ts = cleanup::now_ms();
                let task_id = format!("multi-cleanup-{ts}");
                let status = if fail_count == 0 {
                    "done"
                } else if ok_count == 0 {
                    "failed"
                } else {
                    "partial"
                };
                self.tasks.insert(
                    task_id.clone(),
                    json!({
                        "id": task_id,
                        "title": "跨仓库分支清理",
                        "repo": "",
                        "status": status,
                        "startedAt": ts,
                        "endedAt": cleanup::now_ms(),
                        "ended": true,
                        "succeeded": ok_count,
                        "failed": fail_count,
                        "total": ok_count + fail_count,
                        "items": items,
                    }),
                );
                Ok(json!({ "taskId": task_id }))
            }
            "repo-logos" => {
                let mut out = Vec::new();
                for repo in &self.settings.repos {
                    let root = Path::new(&repo.path);
                    let mut found: Option<(String, &'static str)> = None;
                    let mut custom_unavailable = false;
                    if let Some(custom) = repo.logo_path.as_deref().filter(|s| !s.is_empty()) {
                        let p = Path::new(custom);
                        if let Some(url) = read_logo_data_url(p) {
                            found = Some((url, "custom"));
                        } else {
                            custom_unavailable = true;
                        }
                    }
                    if found.is_none() {
                        for rel in [
                            "assets/icon.png",
                            "assets/logo.svg",
                            "assets/logo.png",
                            "public/favicon.svg",
                            "public/favicon.png",
                            "public/logo.svg",
                            "public/logo.png",
                            "docs/logo.svg",
                            "favicon.svg",
                            "favicon.png",
                            "logo.svg",
                            "logo.png",
                            "icon.png",
                        ] {
                            if let Some(url) = read_logo_data_url(&root.join(rel)) {
                                found = Some((url, "auto"));
                                break;
                            }
                        }
                    }
                    match found {
                        Some((url, source)) => out.push(json!({
                            "path": repo.path,
                            "url": url,
                            "source": source,
                            "customUnavailable": custom_unavailable,
                        })),
                        None => out.push(json!({
                            "path": repo.path,
                            "url": Value::Null,
                            "source": "none",
                            "customUnavailable": custom_unavailable,
                        })),
                    }
                }
                Ok(json!(out))
            }
            "reset-repo-logo" => {
                let f = arg(args, 0)?;
                let target = f.replace('\\', "/").to_ascii_lowercase();
                for repo in &mut self.settings.repos {
                    if repo.path.replace('\\', "/").to_ascii_lowercase() == target {
                        repo.logo_path = None;
                    }
                }
                self.save()?;
                Ok(json!(true))
            }
            "choose" => {
                let chosen = if let Some(folder) = args.first().and_then(Value::as_str) {
                    folder.to_string()
                } else {
                    let Some(folder) = extras::pick_folder_dialog()? else {
                        return Ok(Value::Null);
                    };
                    folder
                };
                let mut info = self.inspect(&chosen)?;
                let root = info["root"].as_str().unwrap();
                let branches = info["branches"].as_array().unwrap();
                let default_branch = pick_default_branch(&info, branches);
                let repo = if let Some(existing) = self
                    .settings
                    .repos
                    .iter()
                    .find(|r| same_path(&r.path, root))
                {
                    existing.clone()
                } else {
                    let repo = Repo {
                        path: root.into(),
                        branch: default_branch.into(),
                        minutes: default_minutes(),
                        ..Default::default()
                    };
                    self.settings.repos.push(repo.clone());
                    if let Err(error) = self.save_settings() {
                        self.settings.repos.pop();
                        return Err(error);
                    }
                    repo
                };
                info["config"] = json!({ "repos": self.settings.repos });
                info["repo"] = json!(repo);
                Ok(info)
            }
            "choose-repo-logo" => {
                let f = arg(args, 0)?;
                let Some(chosen) = extras::pick_logo_dialog()? else {
                    return Ok(json!(false));
                };
                let mut found = false;
                for repo in &mut self.settings.repos {
                    if same_path(&repo.path, f) {
                        repo.logo_path = Some(chosen.clone());
                        found = true;
                        break;
                    }
                }
                if !found {
                    return Err("找不到该仓库。".into());
                }
                self.save()?;
                Ok(json!(true))
            }
            "open-branch" => {
                let f = arg(args, 0)?;
                let remote_name = arg(args, 1)?;
                let branch = arg(args, 2)?;
                let root = self.root(f)?;
                let raw_url = self.git_text(&root, &["remote", "get-url", remote_name])?;
                let remote =
                    extras::parse_remote_url(&raw_url).ok_or("无法解析远程分支地址。")?;
                extras::open_external_url(&extras::branch_url(&remote, branch))?;
                Ok(json!(true))
            }
            "review-requests" => {
                let f = arg(args, 0)?;
                let root = self.root(f)?;
                let names_raw = self.git_text(&root, &["remote"]).unwrap_or_default();
                let mut remotes = Vec::new();
                for name in names_raw.lines().filter(|s| !s.trim().is_empty()) {
                    if let Ok(url) = self.git_text(&root, &["remote", "get-url", name.trim()]) {
                        remotes.push((name.trim().to_string(), url));
                    }
                }
                Ok(json!(extras::list_review_requests(&remotes)))
            }
            "open-review-request" => {
                let f = arg(args, 0)?;
                let remote_name = arg(args, 1)?;
                let id = args
                    .get(2)
                    .and_then(|v| {
                        v.as_u64()
                            .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
                    })
                    .ok_or("合并请求编号无效。")?;
                let root = self.root(f)?;
                let raw_url = self.git_text(&root, &["remote", "get-url", remote_name])?;
                let remote =
                    extras::parse_remote_url(&raw_url).ok_or("无法解析远程地址。")?;
                extras::open_external_url(&extras::review_request_url(&remote, id))?;
                Ok(json!(true))
            }
            "change-content" => {
                let f = arg(args, 0)?;
                let file = arg(args, 1)?;
                let side = arg(args, 2)?;
                if side != "staged" && side != "working" {
                    return Err("无效的查看类型。".into());
                }
                let root = self.root(f)?;
                if let Some(mime) = extras::preview_mime(file) {
                    let bytes = if side == "staged" {
                        match self.command(&root, &["show", &format!(":{file}")], true) {
                            Ok(data) => Some(data),
                            Err(_) => None,
                        }
                    } else {
                        let full = extras::ensure_inside_repo(&root, file)?;
                        extras::read_preview_file(&full)?
                    };
                    return match bytes {
                        None => Ok(json!({ "kind": mime, "missing": true })),
                        Some(data) => Ok(json!({
                            "kind": mime,
                            "missing": false,
                            "dataUrl": format!("data:{mime};base64,{}", encode_base64(&data)),
                        })),
                    };
                }
                let show_text = |spec: &str| -> Result<String> {
                    match self.command(&root, &["show", spec], true) {
                        Ok(data) => extras::decode_text_limit(&data),
                        Err(_) => Ok(String::new()),
                    }
                };
                if side == "staged" {
                    let original = show_text(&format!("HEAD:{file}"))?;
                    let modified = show_text(&format!(":{file}"))?;
                    Ok(json!({ "kind": "text", "original": original, "modified": modified }))
                } else {
                    let original = show_text(&format!(":{file}"))?;
                    let full = extras::ensure_inside_repo(&root, file)?;
                    let modified = if full.is_file() {
                        extras::decode_text_limit(&fs::read(&full).map_err(err)?)?
                    } else {
                        String::new()
                    };
                    Ok(json!({ "kind": "text", "original": original, "modified": modified }))
                }
            }
            "change-action" => self.change_action(args, false),
            "trash-batch" => self.change_action(args, true),
            "sync" | "terminal-sync" => {
                let f = arg(args, 0)?;
                // Scheduled runs (no `manual` flag) honour the failure backoff; user-triggered ones do not.
                let manual = method == "terminal-sync"
                    || args
                        .get(1)
                        .and_then(|o| o.get("manual"))
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                let repo = self.repo(f)?;
                if !manual {
                    if let Some(wait) = self.backoff.remaining(&repo.path, Self::now_ms()) {
                        let minutes = wait.div_ceil(60_000);
                        return Ok(json!({
                            "message": format!("上次同步失败，退避中（约 {minutes} 分钟后自动重试）"),
                            "skipped": true,
                            "time": chrono_like_now(),
                            "state": self.state_payload(),
                        }));
                    }
                }
                let lock_path = self.dir.join("sync.lock");
                let lock_file = fs::OpenOptions::new()
                    .create(true)
                    .read(true)
                    .write(true)
                    .open(&lock_path)
                    .map_err(err)?;
                lock_file
                    .try_lock_exclusive()
                    .map_err(|_| "已有另一个 Git 同步任务正在运行，请稍候。".to_string())?;
                let result = self
                    .root(&repo.path)
                    .and_then(|root| self.run_branch_sync(&root, &repo.branch, &repo.upstream, repo.allow_dirty_sync));
                let _ = FileExt::unlock(&lock_file);
                let now = Self::now_ms();
                match result {
                    Ok(msg) => {
                        self.backoff.success(&repo.path);
                        self.store.record_result(&repo.path, &msg, now);
                        self.save()?;
                        Ok(json!({"message": msg, "time": chrono_like_now(), "state": self.state_payload()}))
                    }
                    Err(e) => {
                        self.backoff.failure(&repo.path, repo.minutes, now);
                        self.store
                            .record_result(&repo.path, &format!("同步失败：{e}"), now);
                        let _ = self.save();
                        Err(e)
                    }
                }
            }
            "terminal-start" | "terminal-stop" | "git.cleanup.execute" => {
                Ok(json!({"status":"unsupported","message":"该操作需要在确认面板中执行。"}))
            }
            _ => Err(format!("Rust 后台暂未开放方法 {method}")),
        }
    }
}

impl Handler for Service {
    fn call(&mut self, method: &str, args: &[Value]) -> Result<Value> {
        self.handle(method, args)
    }
}
fn arg(args: &[Value], i: usize) -> Result<&str> {
    args.get(i)
        .and_then(Value::as_str)
        .ok_or_else(|| "参数无效".into())
}
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
fn lines(s: &str) -> Vec<String> {
    s.lines()
        .filter(|x| !x.is_empty())
        .map(str::to_string)
        .collect()
}
fn same_path(a: &str, b: &str) -> bool {
    if cfg!(windows) {
        a.replace('/', "\\")
            .trim_end_matches('\\')
            .eq_ignore_ascii_case(b.replace('/', "\\").trim_end_matches('\\'))
    } else {
        a == b
    }
}
fn atomic_write<T: Serialize>(file: &Path, value: &T) -> Result<()> {
    atomic_write_bytes(file, &serde_json::to_vec_pretty(value).map_err(err)?)
}
/// Write via a temp file in the same directory and rename over the target.
fn atomic_write_bytes(file: &Path, data: &[u8]) -> Result<()> {
    let temp = file.with_extension("json.tmp");
    fs::write(&temp, data).map_err(err)?;
    fs::rename(&temp, file).map_err(|e| {
        let _ = fs::remove_file(&temp);
        e.to_string()
    })
}
fn chrono_like_now() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    format!(
        "{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs()
    )
}
fn cli() -> Result<()> {
    let a: Vec<String> = env::args().skip(1).collect();
    if a.iter().any(|x| x == "--version") {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    if a.iter().any(|x| x == "--help") {
        println!("git-branch-manager [list|review|sync] [--json]");
        return Ok(());
    }
    let mut s = Service::new()?;
    let json_out = a.iter().any(|x| x == "--json");
    let value = match a.first().map(String::as_str).unwrap_or("list") {
        "review" => s.branch_rows(a.get(1).map(String::as_str).unwrap_or("."), ""),
        "inspect" => s.inspect(a.get(1).map(String::as_str).unwrap_or(".")),
        "sync" => s.handle(
            "sync",
            &[
                Value::String(a.get(1).map(String::as_str).unwrap_or(".").into()),
                json!({"manual": true}),
            ],
        ),
        _ => Ok(json!({"repos":s.settings.repos})),
    }?;
    if json_out {
        println!("{}", serde_json::to_string(&value).map_err(err)?)
    } else {
        println!(
            "Git Branch Manager\n{}",
            serde_json::to_string_pretty(&value).map_err(err)?
        )
    }
    Ok(())
}
fn split_upstream<'a>(remotes: &[String], source: &'a str) -> Option<(&'a str, &'a str)> {
    let remote = remotes
        .iter()
        .filter(|name| {
            source
                .strip_prefix(name.as_str())
                .is_some_and(|rest| rest.starts_with('/'))
        })
        .max_by_key(|name| name.len())?;
    Some((&source[..remote.len()], &source[remote.len() + 1..]))
}

fn pick_default_branch<'a>(info: &'a Value, branches: &'a [Value]) -> &'a str {
    let has = |name: &str| !name.is_empty() && branches.iter().any(|b| b.as_str() == Some(name));
    let origin_default = info["defaultBranch"].as_str().unwrap_or("");
    if has(origin_default) {
        return origin_default;
    }
    for candidate in ["main", "master"] {
        if has(candidate) {
            return candidate;
        }
    }
    let current = info["currentBranch"].as_str().unwrap_or("");
    if has(current) {
        return current;
    }
    branches.first().and_then(Value::as_str).unwrap_or("")
}

fn default_upstream(remotes: &[String], branches: &[String], branch: &str) -> Option<String> {
    let origin = format!("origin/{branch}");
    if branches.contains(&origin) {
        return Some(origin);
    }
    if let Some(source) = branches
        .iter()
        .find(|source| split_upstream(remotes, source).is_some_and(|(_, name)| name == branch))
    {
        return Some(source.clone());
    }
    if remotes.iter().any(|name| name == "origin") {
        return Some(origin);
    }
    (remotes.len() == 1).then(|| format!("{}/{branch}", remotes[0]))
}

impl Service {
    fn git_text(&self, root: &str, args: &[&str]) -> Result<String> {
        let out = self.command(root, args, true)?;
        Ok(String::from_utf8_lossy(&out).trim().to_string())
    }
    fn run_branch_sync(
        &self,
        root: &str,
        branch: &str,
        upstream: &str,
        allow_dirty: bool,
    ) -> Result<String> {
        let current = self.git_text(root, &["branch", "--show-current"])?;
        let on_target = current == branch;
        let local_ref = format!("refs/heads/{branch}");
        self.text(root, &["check-ref-format", &local_ref])?;
        if self
            .text(root, &["show-ref", "--verify", "--quiet", &local_ref])
            .is_err()
        {
            return Ok(format!("已跳过：本地分支 {branch} 不存在。"));
        }
        let (remotes, remote_branches) = self.remote_branches(root)?;
        let source = if upstream.is_empty() {
            let Some(source) = default_upstream(&remotes, &remote_branches, branch) else {
                return Ok("已跳过：没有可用的同名上游，请选择远程分支。".into());
            };
            source
        } else {
            upstream.to_string()
        };
        let Some((remote, remote_branch)) = split_upstream(&remotes, &source) else {
            return Ok(format!("已跳过：{source} 的远程仓库不存在。"));
        };
        let remote_ref = format!("refs/heads/{remote_branch}");
        self.text(root, &["check-ref-format", &remote_ref])?;
        let tracking_ref = format!("refs/remotes/{source}");
        let fetch = |spec: &str| {
            self.command(
                root,
                &[
                    "fetch",
                    "--no-tags",
                    "--no-recurse-submodules",
                    "--no-prune",
                    "--no-prune-tags",
                    "--refmap=",
                    "--",
                    remote,
                    spec,
                ],
                false,
            )
        };
        fetch(&format!("{remote_ref}:{tracking_ref}"))?;
        let remote_oid = self.text(
            root,
            &[
                "rev-parse",
                "--verify",
                &format!("{tracking_ref}^{{commit}}"),
            ],
        )?;
        let cur_label = if current.is_empty() {
            "分离 HEAD"
        } else {
            current.as_str()
        };
        let short = self
            .git_text(root, &["rev-parse", "--short", &local_ref])
            .unwrap_or_default();
        let counts_raw = self.git_text(
            root,
            &[
                "rev-list",
                "--left-right",
                "--count",
                &format!("{local_ref}...{remote_oid}"),
            ],
        )?;
        let parts: Vec<usize> = counts_raw
            .split_whitespace()
            .filter_map(|s| s.parse().ok())
            .collect();
        let (ahead, behind) = (
            parts.first().copied().unwrap_or(0),
            parts.get(1).copied().unwrap_or(0),
        );
        let dirty = !allow_dirty
            && on_target
            && behind > 0
            && ahead == 0
            && !self
                .git_text(root, &["status", "--porcelain", "--untracked-files=normal"])?
                .is_empty();
        let elsewhere =
            !on_target && behind > 0 && ahead == 0 && self.branch_checked_out(root, branch);
        match plan_sync(on_target, ahead, behind, dirty, elsewhere) {
            SyncPlan::UpToDate => Ok(format!("已是最新（{branch} @ {short}）")),
            SyncPlan::LocalAhead => Ok(format!("本地领先 {ahead} 个提交（{branch} @ {short}，未推送）")),
            SyncPlan::Diverged if on_target => Ok(format!(
                "与远程分叉（领先 {ahead} / 落后 {behind}，未自动合并）"
            )),
            SyncPlan::Diverged => Ok(format!(
                "已拉取，{branch} 与远程分叉（领先 {ahead} / 落后 {behind}，当前分支为 {cur_label}，未自动合并）"
            )),
            SyncPlan::Dirty => Ok(format!(
                "已拉取，落后 {behind} 个提交（工作区有未提交变更，未自动合并）"
            )),
            SyncPlan::CheckedOutElsewhere => Ok(format!(
                "已拉取，{branch} 落后 {behind} 个提交（当前分支为 {cur_label}，该分支已在另一个工作树检出，未自动合并）"
            )),
            SyncPlan::MergeCurrent => {
                if self.text(root, &["branch", "--show-current"])? != branch {
                    return Ok("已跳过：检查期间当前分支发生了变化。".into());
                }
                // Let Git check the index and working tree at the point of the fast-forward.
                // Refuse to overwrite ignored files as well, even in a clean-looking tree.
                if let Err(error) = self.command(
                    root,
                    &["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", &remote_oid],
                    false,
                ) {
                    if error.contains("would be overwritten by merge")
                        || error.contains("would be removed by merge")
                        || error.contains("unmerged files")
                    {
                        return Ok(format!("已跳过：落后 {behind} 个提交，本地变更与远端更新冲突，未自动合并。"));
                    }
                    return Err(error);
                }
                let after = self
                    .git_text(root, &["rev-parse", "--short", "HEAD"])
                    .unwrap_or_default();
                Ok(format!(
                    "已同步 {branch}（{short} → {after}，快进 {behind} 个提交）"
                ))
            }
            SyncPlan::FastForwardRef => {
                // No `+` and no --force: git refuses anything that is not a fast-forward,
                // and the working tree / current branch are never touched.
                let spec = format!("{remote_ref}:{local_ref}");
                match fetch(&spec) {
                    Ok(_) => Ok(format!(
                        "已快进本地 {branch}（未切换分支，{behind} 个提交）"
                    )),
                    Err(e) => {
                        let reason = e.lines().next().unwrap_or("").trim().to_string();
                        Ok(format!(
                            "已拉取，{branch} 落后 {behind} 个提交（当前分支为 {cur_label}，无法快进：{reason}，未自动合并）"
                        ))
                    }
                }
            }
        }
    }
    /// Whether `branch` is checked out in any worktree.
    fn branch_checked_out(&self, root: &str, branch: &str) -> bool {
        let raw = self
            .git_text(root, &["worktree", "list", "--porcelain"])
            .unwrap_or_default();
        let wanted = format!("branch refs/heads/{branch}");
        raw.lines().any(|l| l.trim_end() == wanted)
    }
}

/// What a sync check should do, derived from how the compared branch relates to `origin/<branch>`.
#[derive(Debug, PartialEq, Eq)]
enum SyncPlan {
    UpToDate,
    LocalAhead,
    Diverged,
    Dirty,
    CheckedOutElsewhere,
    /// Target branch is checked out: `merge --ff-only`.
    MergeCurrent,
    /// Target branch is not checked out: `fetch origin b:b` (fast-forward only).
    FastForwardRef,
}

fn plan_sync(on_target: bool, ahead: usize, behind: usize, dirty: bool, elsewhere: bool) -> SyncPlan {
    if behind == 0 {
        return if ahead == 0 {
            SyncPlan::UpToDate
        } else {
            SyncPlan::LocalAhead
        };
    }
    if ahead > 0 {
        return SyncPlan::Diverged;
    }
    if on_target {
        if dirty {
            SyncPlan::Dirty
        } else {
            SyncPlan::MergeCurrent
        }
    } else if elsewhere {
        SyncPlan::CheckedOutElsewhere
    } else {
        SyncPlan::FastForwardRef
    }
}

fn read_logo_data_url(path: &Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > 2 * 1024 * 1024 {
        return None;
    }
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "svg" => "image/svg+xml",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        _ => return None,
    };
    let bytes = fs::read(path).ok()?;
    Some(format!("data:{mime};base64,{}", encode_base64(&bytes)))
}

fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as usize;
        let b1 = chunk.get(1).copied().unwrap_or(0) as usize;
        let b2 = chunk.get(2).copied().unwrap_or(0) as usize;
        out.push(TABLE[b0 >> 2] as char);
        out.push(TABLE[((b0 & 0x03) << 4) | (b1 >> 4)] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((b1 & 0x0f) << 2) | (b2 >> 6)] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[b2 & 0x3f] as char
        } else {
            '='
        });
    }
    out
}

fn main() {
    let result = if env::args().len() > 1 {
        cli()
    } else {
        Service::new().and_then(|s| run(ID, s))
    };
    if let Err(e) = result {
        eprintln!("{e}");
        std::process::exit(1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    static COUNTER: AtomicU32 = AtomicU32::new(0);

    fn temp_dir(tag: &str) -> PathBuf {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = env::temp_dir().join(format!("gbm-test-{}-{tag}-{n}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }
    fn git(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(["-c", "user.name=tester", "-c", "user.email=tester@example.com"])
            .args(["-c", "commit.gpgsign=false", "-c", "protocol.file.allow=always"])
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }
    fn commit(dir: &Path, name: &str) {
        fs::write(dir.join(name), name).unwrap();
        git(dir, &["add", "."]);
        git(dir, &["commit", "-m", name]);
    }
    fn service(tag: &str) -> Service {
        Service::open(temp_dir(tag).join("cfg")).unwrap()
    }
    /// origin (bare) + `work` clone + `other` clone, all on `main` with one commit.
    fn fixture(tag: &str) -> (PathBuf, PathBuf, PathBuf) {
        let base = temp_dir(tag);
        let origin = base.join("origin.git");
        fs::create_dir_all(&origin).unwrap();
        git(&origin, &["init", "--bare", "-b", "main"]);
        let work = base.join("work");
        let other = base.join("other");
        for p in [&work, &other] {
            fs::create_dir_all(p).unwrap();
            git(p, &["init", "-b", "main"]);
            git(p, &["remote", "add", "origin", origin.to_str().unwrap()]);
        }
        commit(&work, "a.txt");
        git(&work, &["push", "-u", "origin", "main"]);
        git(&other, &["pull", "origin", "main"]);
        (origin, work, other)
    }
    fn push_from_other(other: &Path, name: &str) {
        commit(other, name);
        git(other, &["push", "origin", "main"]);
    }

    #[test]
    fn state_includes_progress_without_copying_the_full_log() {
        let dir = temp_dir("task-summary");
        let mut service = Service::open(dir.clone()).unwrap();
        service.tasks.insert("test".into(), json!({
            "id":"test","repo":"example","startedAt":11,"endedAt":20,
            "succeeded":1,"failed":1,"total":2,
            "items":[{"scope":"remote","message":"not a summary"}]
        }));
        let summary = &service.state_payload()["tasks"][0];
        assert_eq!(summary["processed"], 2);
        assert_eq!(summary["done"], 1);
        assert_eq!(summary["ended"], 20);
        assert_eq!(summary["remote"], true);
        assert!(summary.get("items").is_none());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn dedupe_identical_result_only_refreshes_last_checked() {
        let mut s = HistoryStore::default();
        assert!(s.record_result("r", "已是最新（main @ abc）", 10));
        assert!(!s.record_result("r", "已是最新（main @ abc）", 20));
        assert_eq!(s.history.len(), 1);
        assert_eq!(s.last_checked["r"], 20);
        // different commit / different behind count / failure all count as changes
        assert!(s.record_result("r", "已是最新（main @ def）", 30));
        assert!(s.record_result("r", "已拉取，main 落后 3 个提交（当前分支为 x，未自动合并）", 40));
        assert!(!s.record_result("r", "已拉取，main 落后 3 个提交（当前分支为 x，未自动合并）", 50));
        assert!(s.record_result("r", "已拉取，main 落后 4 个提交（当前分支为 x，未自动合并）", 60));
        assert!(s.record_result("r", "同步失败：boom", 70));
        assert!(!s.record_result("r", "同步失败：boom", 80));
        assert!(s.record_result("r", "同步失败：other", 90));
        assert_eq!(s.history.len(), 6);
    }

    #[test]
    fn dedupe_is_per_repo() {
        let mut s = HistoryStore::default();
        assert!(s.record_result("a", "已是最新（main @ abc）", 1));
        assert!(s.record_result("b", "已是最新（main @ abc）", 2));
        assert!(!s.record_result("a", "已是最新（main @ abc）", 3));
        assert_eq!(s.history.len(), 2);
    }

    #[test]
    fn history_is_capped() {
        let mut s = HistoryStore::default();
        for i in 0..(HISTORY_LIMIT + 20) {
            s.record_result("r", &format!("m{i}"), i as u64);
        }
        assert_eq!(s.history.len(), HISTORY_LIMIT);
    }

    #[test]
    fn backoff_grows_caps_and_resets() {
        let mut prev = 0;
        for n in 1..=4 {
            let d = backoff_delay_ms(n, 1, "repo-a");
            assert!(d > prev, "delay must grow: {d} <= {prev}");
            prev = d;
        }
        for n in [10, 30, 200] {
            assert!(backoff_delay_ms(n, 15, "repo-a") <= BACKOFF_CAP_MS);
            assert!(backoff_delay_ms(n, 1440, "repo-a") <= BACKOFF_CAP_MS);
        }
        let mut b = Backoff::default();
        assert!(b.remaining("r", 0).is_none());
        b.failure("r", 1, 1_000);
        assert!(b.remaining("r", 1_000).is_some());
        let wait = b.remaining("r", 1_000).unwrap();
        assert!(b.remaining("r", 1_000 + wait).is_none());
        b.failure("r", 1, 1_000);
        assert!(b.remaining("r", 1_000).unwrap() > wait);
        b.success("r");
        assert!(b.remaining("r", 1_000).is_none());
    }

    #[test]
    fn backoff_spreads_repos_at_the_cap() {
        let delays: std::collections::HashSet<u64> = (0..8)
            .map(|i| backoff_delay_ms(30, 15, &format!("repo-{i}")))
            .collect();
        assert!(delays.len() > 1, "repos at the cap must not retry in lockstep");
    }

    #[test]
    fn plan_covers_every_relation() {
        assert_eq!(plan_sync(true, 0, 0, false, false), SyncPlan::UpToDate);
        assert_eq!(plan_sync(false, 0, 0, false, false), SyncPlan::UpToDate);
        assert_eq!(plan_sync(true, 2, 0, false, false), SyncPlan::LocalAhead);
        assert_eq!(plan_sync(false, 1, 3, false, false), SyncPlan::Diverged);
        assert_eq!(plan_sync(true, 0, 3, true, false), SyncPlan::Dirty);
        assert_eq!(plan_sync(true, 0, 3, false, false), SyncPlan::MergeCurrent);
        assert_eq!(plan_sync(false, 0, 3, false, false), SyncPlan::FastForwardRef);
        assert_eq!(plan_sync(false, 0, 3, false, true), SyncPlan::CheckedOutElsewhere);
    }

    #[test]
    fn fast_forwards_target_branch_without_switching() {
        let (_o, work, other) = fixture("ff");
        git(&work, &["checkout", "-b", "feat/x"]);
        commit(&work, "feat.txt");
        push_from_other(&other, "b.txt");
        push_from_other(&other, "c.txt");
        let s = service("ff-svc");
        let root = work.to_str().unwrap();
        let msg = s.run_branch_sync(root, "main", "", false).unwrap();
        assert_eq!(msg, "已快进本地 main（未切换分支，2 个提交）");
        assert_eq!(git(&work, &["branch", "--show-current"]), "feat/x");
        assert_eq!(
            git(&work, &["rev-parse", "main"]),
            git(&work, &["rev-parse", "origin/main"])
        );
        assert!(!work.join("b.txt").exists(), "working tree must be untouched");
        let again = s.run_branch_sync(root, "main", "", false).unwrap();
        assert!(again.starts_with("已是最新（main @ "), "{again}");
        assert_eq!(again, s.run_branch_sync(root, "main", "", false).unwrap());
    }

    #[test]
    fn does_not_force_diverged_or_worktree_checked_out_branch() {
        let (_o, work, other) = fixture("nff");
        git(&work, &["checkout", "-b", "feat/x"]);
        // diverged: local main has its own commit, origin has another
        git(&work, &["checkout", "main"]);
        commit(&work, "local.txt");
        git(&work, &["checkout", "feat/x"]);
        push_from_other(&other, "remote.txt");
        let s = service("nff-svc");
        let root = work.to_str().unwrap();
        let before = git(&work, &["rev-parse", "main"]);
        let msg = s.run_branch_sync(root, "main", "", false).unwrap();
        assert!(msg.contains("分叉") && msg.contains("未自动合并"), "{msg}");
        assert_eq!(git(&work, &["rev-parse", "main"]), before);

        // checked out in another worktree: behind only
        let (_o2, work2, other2) = fixture("wt");
        git(&work2, &["checkout", "-b", "feat/y"]);
        let wt = work2.parent().unwrap().join("wt-main");
        git(&work2, &["worktree", "add", wt.to_str().unwrap(), "main"]);
        push_from_other(&other2, "n.txt");
        let before = git(&work2, &["rev-parse", "main"]);
        let msg = s.run_branch_sync(work2.to_str().unwrap(), "main", "", false).unwrap();
        assert!(msg.contains("另一个工作树") && msg.contains("未自动合并"), "{msg}");
        assert_eq!(git(&work2, &["rev-parse", "main"]), before);
    }

    #[test]
    fn detects_worktree_branch_and_syncs_the_selected_remote_ref() {
        let (origin, work, other) = fixture("upstream");
        let subdir = work.join("subdir");
        fs::create_dir(&subdir).unwrap();
        git(&work, &["switch", "-c", "feature/local"]);
        git(&work, &["remote", "rename", "origin", "mirror"]);
        git(&other, &["push", "origin", "HEAD:refs/heads/feature/local"]);
        git(&other, &["switch", "-c", "release/next"]);
        commit(&other, "selected.txt");
        git(&other, &["push", "origin", "release/next"]);
        git(&work, &["fetch", "mirror"]);
        let mut s = service("upstream-svc");
        let info = s.inspect(subdir.to_str().unwrap()).unwrap();
        assert_eq!(info["currentBranch"], "feature/local");
        assert_eq!(
            info["syncUpstreams"]["feature/local"],
            "mirror/feature/local"
        );
        assert!(info["remoteBranches"]
            .as_array()
            .unwrap()
            .contains(&json!("mirror/release/next")));
        let added = s.handle("choose", &[json!(subdir)]).unwrap();
        let mut settings = added["repo"].clone();
        assert_eq!(settings["branch"], "main");
        settings["branch"] = json!("feature/local");
        settings["upstream"] = json!("mirror/release/next");
        let saved = s.handle("configure", &[settings]).unwrap();
        assert_eq!(saved["upstream"], "mirror/release/next");
        assert_eq!(
            Service::open(s.dir.clone())
                .unwrap()
                .handle("initial", &[])
                .unwrap()["config"]["repos"][0]["upstream"],
            "mirror/release/next"
        );
        s.handle(
            "sync",
            &[added["repo"]["path"].clone(), json!({"manual": true})],
        )
        .unwrap();
        assert_eq!(
            git(&work, &["rev-parse", "HEAD"]),
            git(&other, &["rev-parse", "HEAD"])
        );
        assert_eq!(git(&work, &["branch", "--show-current"]), "feature/local");
        assert!(work.join("selected.txt").exists());
        assert_eq!(
            git(&origin, &["rev-parse", "refs/heads/feature/local"]),
            git(&work, &["rev-parse", "mirror/feature/local"])
        );
    }

    #[test]
    fn discard_restores_only_selected_worktree_paths_and_refuses_stale_actions() {
        let work = temp_dir("discard");
        git(&work, &["init", "-b", "main"]);
        let name = "示例 [1].txt";
        let other = "示例 1.txt";
        fs::write(work.join(name), "first").unwrap();
        fs::write(work.join(other), "first").unwrap();
        commit(&work, "deleted.txt");
        fs::write(work.join(name), "index").unwrap();
        git(&work, &["--literal-pathspecs", "add", "--", name]);
        fs::write(work.join(name), "second").unwrap();
        fs::write(work.join(other), "keep").unwrap();
        fs::remove_file(work.join("deleted.txt")).unwrap();
        let mut s = service("discard-svc");
        let folder = s.handle("choose", &[json!(work)]).unwrap()["repo"]["path"].clone();
        let rows = s.handle("changes", &[folder.clone()]).unwrap();
        let version = |file: &str| rows.as_array().unwrap().iter()
            .find(|row| row["path"] == file).unwrap()["version"].clone();
        let action = |file: &str, kind: &str| [folder.clone(), json!(file), json!(kind), version(name)];
        assert!(s.handle("change-action", &action("../outside", "discard")).is_err());
        assert!(s.handle("change-action", &action(name, "trash")).is_err());
        s.handle("change-action", &action(name, "discard")).unwrap();
        assert_eq!(fs::read_to_string(work.join(name)).unwrap(), "index");
        assert_eq!(git(&work, &["show", &format!(":{name}")]), "index");
        assert_eq!(fs::read_to_string(work.join(other)).unwrap(), "keep");
        fs::write(work.join(other), "changed again").unwrap();
        let batch = s.handle("trash-batch", &[folder.clone(), json!(["deleted.txt", other, name]),
            json!([version("deleted.txt"), version(other), version(name)])]).unwrap();
        assert_eq!(batch["moved"], json!(["deleted.txt"]));
        assert_eq!(batch["failed"].as_array().unwrap().len(), 2);
        assert_eq!(fs::read_to_string(work.join("deleted.txt")).unwrap(), "deleted.txt");
        assert_eq!(fs::read_to_string(work.join(other)).unwrap(), "changed again");
        assert_eq!(fs::read_to_string(work.join(name)).unwrap(), "index");
        let fresh = s.handle("changes", &[folder.clone()]).unwrap();
        let row = fresh.as_array().unwrap().iter().find(|row| row["path"] == name).unwrap();
        s.handle("change-action", &[folder, json!(name), json!("unstage"), row["version"].clone()]).unwrap();
        assert_eq!(git(&work, &["show", &format!(":{name}")]), "first");
        assert_eq!(fs::read_to_string(work.join(name)).unwrap(), "index");
        assert_eq!(s.store.history.len(), 3);
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "uses the Windows Recycle Bin for a temporary file"]
    fn recycle_untracked_windows_file() {
        let work = temp_dir("recycle");
        git(&work, &["init", "-b", "main"]);
        commit(&work, "keep.txt");
        let file = "回收站测试 ' [1].txt";
        fs::write(work.join(file), "temporary test data").unwrap();
        let mut s = service("recycle-svc");
        let folder = s.handle("choose", &[json!(work)]).unwrap()["repo"]["path"].clone();
        let row = s.handle("changes", &[folder.clone()]).unwrap()[0].clone();
        assert_eq!(row["status"], "??");
        s.handle("change-action", &[folder, json!(file), json!("trash"), row["version"].clone()]).unwrap();
        assert!(!work.join(file).exists());
        assert!(work.join("keep.txt").exists());
    }

    #[test]
    fn dirty_sync_is_opt_in_and_preserves_both_layers() {
        let (_, work, other) = fixture("dirty");
        let mut s = service("dirty-svc");
        let mut repo = s.handle("choose", &[json!(work)]).unwrap()["repo"].clone();
        assert!(repo.get("allowDirtySync").is_none());
        fs::write(work.join("a.txt"), "staged").unwrap();
        git(&work, &["add", "a.txt"]);
        fs::write(work.join("a.txt"), "working").unwrap();
        fs::write(work.join("new.txt"), "mine").unwrap();
        push_from_other(&other, "remote.txt");
        let args = [repo["path"].clone()];
        let skipped = s.handle("sync", &args).unwrap();
        assert!(skipped["message"].as_str().unwrap().contains("未自动合并"));
        assert!(!work.join("remote.txt").exists());
        repo["allowDirtySync"] = json!(true);
        s.handle("configure", &[repo]).unwrap();
        let mut s = Service::open(s.dir.clone()).unwrap();
        let result = s.handle("terminal-sync", &args).unwrap();
        assert!(result["message"].as_str().unwrap().contains("已同步"), "{result}");
        assert!(work.join("remote.txt").exists());
        assert_eq!(git(&work, &["show", ":a.txt"]), "staged");
        assert_eq!(fs::read_to_string(work.join("a.txt")).unwrap(), "working");
        assert_eq!(fs::read_to_string(work.join("new.txt")).unwrap(), "mine");
        assert_eq!(git(&work, &["stash", "list"]), "");
    }

    #[test]
    fn conflicting_fast_forward_is_skipped_without_backoff_or_partial_writes() {
        let (_, work, other) = fixture("overlap");
        let mut s = service("overlap-svc");
        let mut repo = s.handle("choose", &[json!(work)]).unwrap()["repo"].clone();
        repo["allowDirtySync"] = json!(true);
        let args = [repo["path"].clone()];
        s.handle("configure", &[repo]).unwrap();
        let head = git(&work, &["rev-parse", "HEAD"]);
        fs::write(other.join("a.txt"), "upstream").unwrap();
        push_from_other(&other, "incoming.txt");
        for name in ["a.txt", "incoming.txt"] {
            fs::write(work.join(name), "mine").unwrap();
            let msg = s.handle("sync", &args).unwrap();
            assert!(msg["message"].as_str().unwrap().contains("冲突"), "{msg}");
            assert_eq!(git(&work, &["rev-parse", "HEAD"]), head);
            assert_eq!(fs::read_to_string(work.join(name)).unwrap(), "mine");
            if name == "a.txt" {
                assert!(!work.join("incoming.txt").exists());
                git(&work, &["restore", "--", name]);
            }
        }
        fs::write(work.join(".git/info/exclude"), "incoming.txt\n").unwrap();
        let msg = s.handle("sync", &args).unwrap();
        assert!(msg["message"].as_str().unwrap().contains("冲突"), "{msg}");
        assert_eq!(fs::read_to_string(work.join("incoming.txt")).unwrap(), "mine");
        assert_eq!(git(&work, &["show", ":a.txt"]), "a.txt");
    }

    #[test]
    fn current_target_branch_still_fast_forwards_in_place() {
        let (_o, work, other) = fixture("cur");
        push_from_other(&other, "b.txt");
        let s = service("cur-svc");
        let msg = s.run_branch_sync(work.to_str().unwrap(), "main", "", false).unwrap();
        assert!(msg.starts_with("已同步 main（") && msg.contains("快进 1 个提交"), "{msg}");
        assert!(work.join("b.txt").exists());
    }

    #[test]
    fn settings_written_only_when_changed_and_history_migrates() {
        let dir = temp_dir("mig").join("cfg");
        fs::create_dir_all(&dir).unwrap();
        let legacy = json!({
            "repos": [{"path": "/tmp/x", "branch": "main", "minutes": 15, "enabled": true}],
            "history": [
                {"repo": "/tmp/x", "message": "m2", "time": 2},
                {"repo": "/tmp/x", "message": "m1", "time": 1}
            ],
            "updates": null
        });
        fs::write(dir.join("settings.json"), serde_json::to_vec(&legacy).unwrap()).unwrap();
        let mut s = Service::open(dir.clone()).unwrap();
        assert_eq!(s.store.history.len(), 2);
        let settings_text = fs::read_to_string(dir.join("settings.json")).unwrap();
        assert!(!settings_text.contains("history"), "history left in settings.json");
        let hist: Value = serde_json::from_slice(&fs::read(dir.join("history.json")).unwrap()).unwrap();
        assert_eq!(hist["history"].as_array().unwrap().len(), 2);
        assert_eq!(hist["history"][0]["message"], "m2");
        assert!(!dir.join("settings.json.tmp").exists() && !dir.join("history.json.tmp").exists());
        // unchanged settings are not rewritten
        assert!(!s.save_settings().unwrap());
        s.settings.repos[0].minutes = 30;
        assert!(s.save_settings().unwrap());
        assert!(!s.save_settings().unwrap());
        // reload: nothing lost, and migrating again is a no-op
        let s2 = Service::open(dir.clone()).unwrap();
        assert_eq!(s2.store.history.len(), 2);
        assert_eq!(s2.settings.repos[0].minutes, 30);
    }

    #[test]
    fn last_checked_flush_is_throttled_but_history_is_immediate() {
        let dir = temp_dir("flush");
        let file = dir.join("history.json");
        let mut s = HistoryStore::default();
        s.record_result("r", "m", 1_000);
        assert!(s.flush(&file, 1_000, false).unwrap(), "new entry written immediately");
        s.record_result("r", "m", 2_000);
        assert!(!s.flush(&file, 2_000, false).unwrap(), "lastChecked alone is throttled");
        assert!(s.flush(&file, 1_000 + LAST_CHECKED_FLUSH_MS, false).unwrap());
        let on_disk: HistoryStore = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        assert_eq!(on_disk.last_checked["r"], 2_000);
    }

    #[test]
    fn sync_handler_dedupes_backs_off_and_resets() {
        let (_o, work, _other) = fixture("handler");
        let mut s = service("handler-svc");
        let path = work.to_str().unwrap().to_string();
        s.settings.repos.push(Repo {
            path: path.clone(),
            branch: "main".into(),
            minutes: 1,
            ..Default::default()
        });
        for _ in 0..3 {
            s.handle("sync", &[json!(path)]).unwrap();
        }
        let hist: Vec<&Value> = s.store.history.iter().filter(|e| e["repo"] == path.as_str()).collect();
        assert_eq!(hist.len(), 1, "identical results must not repeat");
        let state = s.state_payload();
        assert!(state["jobs"][&path]["lastChecked"].as_u64().is_some());

        // break origin: failure is logged once, then scheduled runs are skipped
        git(&work, &["remote", "set-url", "origin", work.join("missing").to_str().unwrap()]);
        assert!(s.handle("sync", &[json!(path), json!({"manual": true})]).is_err());
        let after_first = s.store.history.len();
        assert!(s.handle("sync", &[json!(path)]).unwrap()["skipped"] == json!(true));
        assert_eq!(s.store.history.len(), after_first);
        assert!(s.handle("sync", &[json!(path), json!({"manual": true})]).is_err());
        assert_eq!(s.store.history.len(), after_first, "same failure is not logged twice");
        assert_eq!(s.state_payload()["jobs"][&path]["failures"], json!(2));

        // recover: success resets the backoff
        git(&work, &["remote", "set-url", "origin", work.parent().unwrap().join("origin.git").to_str().unwrap()]);
        s.handle("sync", &[json!(path), json!({"manual": true})]).unwrap();
        assert!(s.backoff.remaining(&path, Service::now_ms()).is_none());
        assert!(s.state_payload()["jobs"][&path].get("failures").is_none());
    }
}