use fs2::FileExt;
use harness_native_plugin::{run, Handler, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

const ID: &str = "git-branch-manager";

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
struct Repo {
    path: String,
    #[serde(default)]
    branch: String,
    #[serde(default = "default_minutes")]
    minutes: u32,
    #[serde(default)]
    enabled: bool,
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
    #[serde(default)]
    history: Vec<Value>,
    #[serde(default)]
    updates: Value,
}

struct Service {
    dir: PathBuf,
    settings: Settings,
}

impl Service {
    fn now_ms() -> u64 {
        use std::time::{SystemTime, UNIX_EPOCH};
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64
    }
    fn state_payload(&self) -> Value {
        let mut jobs = serde_json::Map::new();
        for r in &self.settings.repos {
            jobs.insert(
                r.path.clone(),
                json!({"running": r.enabled, "busy": false}),
            );
        }
        json!({
            "repos": self.settings.repos,
            "history": self.settings.history,
            "jobs": jobs,
        })
    }
    fn push_history(&mut self, repo: &str, message: impl Into<String>) {
        self.settings.history.insert(
            0,
            json!({
                "repo": repo,
                "message": message.into(),
                "time": Self::now_ms(),
            }),
        );
        self.settings.history.truncate(100);
    }
    fn new() -> Result<Self> {
        let root = env::var_os("HMCK_V2_ROOT")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."));
        let dir = root.join(ID);
        fs::create_dir_all(&dir).map_err(err)?;
        let file = dir.join("settings.json");
        let settings = match fs::read(&file) {
            Ok(data) => serde_json::from_slice(&data).map_err(err)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let value = Settings::default();
                atomic_write(&file, &value)?;
                value
            }
            Err(e) => return Err(err(e)),
        };
        Ok(Self { dir, settings })
    }
    fn save(&self) -> Result<()> {
        atomic_write(&self.dir.join("settings.json"), &self.settings)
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
    fn inspect(&self, folder: &str) -> Result<Value> {
        let root = self.root(folder)?;
        let branches = lines(&self.text(
            &root,
            &["for-each-ref", "--format=%(refname:short)", "refs/heads/"],
        )?);
        if branches.is_empty() {
            return Err("仓库没有可用的本地分支。".into());
        };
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
            .unwrap_or_default()
            .trim_start_matches("origin/")
            .to_string();
        Ok(json!({"root":root,"branches":branches,"defaultBranch":default}))
    }
    fn branch_rows(&self, folder: &str, base: &str) -> Result<Value> {
        let root = self.root(folder)?;
        let data = self.text(
            &root,
            &[
                "for-each-ref",
                "--format=%(refname)%00%(objectname)%00%(HEAD)",
                "refs/heads/",
                "refs/remotes/",
            ],
        )?;
        let remotes = lines(&self.text(&root, &["remote"]).unwrap_or_default());
        let mut rows = Vec::new();
        for line in data.split('\n').filter(|x| !x.is_empty()) {
            let p: Vec<&str> = line.split('\0').collect();
            if p.len() < 3 {
                continue;
            };
            let local = p[0].starts_with("refs/heads/");
            let short = &p[0][if local { 11 } else { 13 }..];
            let remote = if local {
                "".to_string()
            } else {
                remotes
                    .iter()
                    .find(|r| short.starts_with(&format!("{}/", r)))
                    .cloned()
                    .unwrap_or_default()
            };
            let name = if local {
                short.to_string()
            } else {
                short
                    .strip_prefix(&format!("{}/", remote))
                    .unwrap_or(short)
                    .to_string()
            };
            if !name.is_empty() {
                rows.push(json!({"ref":p[0],"oid":p[1],"name":name,"remote":remote,"type":if local{"local"}else{"remote"},"current":p[2]=="*"}))
            }
        }
        let locals: Vec<Value> = rows
            .iter()
            .filter(|r| r["type"] == "local")
            .cloned()
            .collect();
        let fallback = if base.is_empty() {
            self.text(
                &root,
                &[
                    "symbolic-ref",
                    "--quiet",
                    "--short",
                    "refs/remotes/origin/HEAD",
                ],
            )
            .unwrap_or_default()
            .trim_start_matches("origin/")
            .to_string()
        } else {
            base.to_string()
        };
        let base_name = if locals.iter().any(|r| r["name"] == fallback) {
            fallback
        } else {
            locals
                .first()
                .and_then(|r| r["name"].as_str())
                .unwrap_or("")
                .to_string()
        };
        let mut groups = Vec::new();
        for row in rows {
            let name = row["name"].as_str().unwrap_or("").to_string();
            if let Some(g) = groups.iter_mut().find(|g: &&mut Value| g["name"] == name) {
                if row["type"] == "local" {
                    g["local"] = row
                } else {
                    g["remotes"].as_array_mut().unwrap().push(row)
                }
            } else {
                groups.push(json!({"name":name,"local":if row["type"]=="local"{row.clone()}else{Value::Null},"remotes":if row["type"]=="local"{vec![]}else{vec![row]}}))
            }
        }
        Ok(
            json!({"base":base_name,"baseExists":locals.iter().any(|r|r["name"]==base_name),"baseOptions":locals.iter().filter_map(|r|r["name"].as_str()).collect::<Vec<_>>(),"branches":groups}),
        )
    }
    fn changes(&self, folder: &str) -> Result<Value> {
        let root = self.root(folder)?;
        let raw = self.command(
            &root,
            &["status", "--porcelain=v1", "-z", "--untracked-files=all"],
            true,
        )?;
        let text = String::from_utf8_lossy(&raw);
        let parts: Vec<&str> = text.split('\0').collect();
        let mut rows = Vec::new();
        let mut i = 0;
        while i < parts.len() && !parts[i].is_empty() {
            let e = parts[i];
            if e.len() < 4 {
                break;
            }
            let status = &e[..2];
            let name = &e[3..];
            let original = if status.contains('R') || status.contains('C') {
                i += 1;
                parts.get(i).copied().unwrap_or(name)
            } else {
                name
            };
            rows.push(json!({"path":name,"original":original,"status":status}));
            i += 1
        }
        Ok(Value::Array(rows))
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
            "branches" => self.branch_rows(
                arg(args, 0)?,
                args.get(1).and_then(Value::as_str).unwrap_or(""),
            ),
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
                let mut found = false;
                for r in &mut self.settings.repos {
                    if same_path(&r.path, folder) {
                        if let Some(b) = v.get("branch").and_then(Value::as_str) {
                            r.branch = b.into()
                        }
                        if let Some(m) = v.get("minutes").and_then(Value::as_u64) {
                            r.minutes = m as u32
                        }
                        found = true
                    }
                }
                if !found {
                    return Err("找不到该仓库。".into());
                }
                self.save()?;
                Ok(json!(true))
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
                Ok(json!(true))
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
                        enabled: false,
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
            "cleanup-review" | "cleanup-scan-v2" | "cleanup-plan-v2" => {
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
            "sync" | "terminal-sync" => {
                let f = arg(args, 0)?;
                let repo = self.repo(f)?;
                let root = self.root(&repo.path)?;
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
                let result = self.run_branch_sync(&root, &repo.branch);
                let _ = lock_file.unlock();
                match result {
                    Ok(msg) => {
                        self.push_history(&repo.path, msg.clone());
                        self.save()?;
                        Ok(json!({"message": msg, "time": chrono_like_now(), "state": self.state_payload()}))
                    }
                    Err(e) => {
                        self.push_history(&repo.path, format!("同步失败：{e}"));
                        let _ = self.save();
                        Err(e)
                    }
                }
            }
            "terminal-start" | "terminal-stop" | "cleanup-execute-v2" | "git.cleanup.execute" => {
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
    let temp = file.with_extension("json.tmp");
    fs::write(&temp, serde_json::to_vec_pretty(value).map_err(err)?).map_err(err)?;
    fs::rename(temp, file).map_err(err)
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
        println!("2.0.3");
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
            &[Value::String(
                a.get(1).map(String::as_str).unwrap_or(".").into(),
            )],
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
impl Service {
    fn git_text(&self, root: &str, args: &[&str]) -> Result<String> {
        let out = self.command(root, args, true)?;
        Ok(String::from_utf8_lossy(&out).trim().to_string())
    }
    fn run_branch_sync(&self, root: &str, branch: &str) -> Result<String> {
        let before = self
            .git_text(root, &["rev-parse", "--short", "HEAD"])
            .unwrap_or_default();
        let current = self
            .git_text(root, &["branch", "--show-current"])
            .unwrap_or_default();
        self.command(root, ["fetch", "--prune", "origin"].as_slice(), false)?;
        let remote_ref = format!("origin/{branch}");
        let Ok(counts_raw) =
            self.git_text(root, &["rev-list", "--left-right", "--count", &format!("HEAD...{remote_ref}")])
        else {
            return Ok(format!("已拉取远端（未找到 {remote_ref}）"));
        };
        let parts: Vec<usize> = counts_raw
            .split_whitespace()
            .filter_map(|s| s.parse().ok())
            .collect();
        let (ahead, behind) = (
            parts.first().copied().unwrap_or(0),
            parts.get(1).copied().unwrap_or(0),
        );
        if ahead == 0 && behind == 0 {
            return Ok(format!("已是最新（{branch} @ {before}）"));
        }
        if behind == 0 && ahead > 0 {
            return Ok(format!("本地领先 {ahead} 个提交（{branch} @ {before}，未推送）"));
        }
        if current != branch {
            return Ok(format!(
                "已拉取，{branch} 落后 {behind} 个提交（当前分支为 {current}，未自动合并）"
            ));
        }
        if ahead > 0 {
            return Ok(format!(
                "与远程分叉（领先 {ahead} / 落后 {behind}，未自动合并）"
            ));
        }
        let dirty = self
            .git_text(root, &["status", "--porcelain"])
            .unwrap_or_default();
        if !dirty.is_empty() {
            return Ok(format!(
                "已拉取，落后 {behind} 个提交（工作区有未提交变更，未自动合并）"
            ));
        }
        self.command(root, ["merge", "--ff-only", &remote_ref].as_slice(), false)?;
        let after = self
            .git_text(root, &["rev-parse", "--short", "HEAD"])
            .unwrap_or_default();
        Ok(format!(
            "已同步 {branch}（{before} → {after}，快进 {behind} 个提交）"
        ))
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
