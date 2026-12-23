use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const TEXT_LIMIT: usize = 1024 * 1024;
const PREVIEW_LIMIT: usize = 20 * 1024 * 1024;

/// Opens a repository / worktree folder in the file manager, Windows Terminal or VS Code.
pub(crate) fn open_folder_target(path: &str, target: &str) -> Result<(), String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("项目路径为空".into());
    }
    let dir = Path::new(trimmed);
    if !dir.is_dir() {
        return Err(format!("项目目录不存在：{trimmed}"));
    }
    #[cfg(target_os = "windows")]
    {
        let quiet = |mut cmd: Command| {
            cmd.creation_flags(CREATE_NO_WINDOW)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            cmd
        };
        match target {
            "files" => {
                let mut cmd = Command::new("explorer.exe");
                cmd.arg(dir).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
                cmd.spawn().map_err(|e| format!("无法打开文件管理器：{e}"))?;
            }
            "terminal" => {
                let mut wt = Command::new("wt.exe");
                wt.args(["-d", trimmed]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
                if wt.spawn().is_err() {
                    let mut cmd = Command::new("cmd.exe");
                    cmd.args(["/c", "start", "", "/d", trimmed, "cmd.exe"]);
                    quiet(cmd).spawn().map_err(|e| format!("无法打开终端：{e}"))?;
                }
            }
            "vscode" => {
                let mut cmd = Command::new("cmd.exe");
                cmd.args(["/c", "code", trimmed]);
                quiet(cmd).spawn().map_err(|e| format!("无法打开 VS Code：{e}"))?;
            }
            _ => return Err(format!("不支持的打开方式：{target}")),
        }
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = target;
        Err("当前平台暂不支持此操作".into())
    }
}

pub(crate) fn open_external_url(href: &str) -> Result<(), String> {
    let trimmed = href.trim();
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
        return Err("仅支持打开 http/https 链接".into());
    }
    if trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err("链接包含非法字符".into());
    }
    #[cfg(target_os = "windows")]
    {
        Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", trimmed])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("无法打开浏览器：{e}"))?;
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(trimmed)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("无法打开浏览器：{e}"))?;
        return Ok(());
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(trimmed)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("无法打开浏览器：{e}"))?;
        return Ok(());
    }
}

#[derive(Clone, Debug)]
pub(crate) struct RemoteInfo {
    pub host: String,
    pub project: String,
    pub provider: &'static str,
}

fn percent_encode_segment(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push_str(&format!("{b:02X}"));
        }
    }
    out
}

fn encode_project_path(project: &str) -> String {
    project
        .split('/')
        .map(percent_encode_segment)
        .collect::<Vec<_>>()
        .join("/")
}

pub(crate) fn parse_remote_url(raw: &str) -> Option<RemoteInfo> {
    let raw = raw.trim();
    if raw.is_empty() || raw.len() > 4096 {
        return None;
    }
    let normalized = if let Some(rest) = raw.strip_prefix("https://") {
        rest.to_string()
    } else if let Some(rest) = raw.strip_prefix("http://") {
        rest.to_string()
    } else if let Some(rest) = raw.strip_prefix("ssh://") {
        rest.to_string()
    } else if let Some(at_idx) = raw.find('@') {
        let after_at = &raw[at_idx + 1..];
        if after_at.contains("://") {
            return None;
        }
        let colon = after_at.find(':')?;
        let host = &after_at[..colon];
        let path = &after_at[colon + 1..];
        if host.is_empty() || host.contains('/') || path.is_empty() {
            return None;
        }
        format!("{host}/{path}")
    } else {
        return None;
    };

    // Strip optional userinfo@
    let without_user = match normalized.find('/') {
        Some(slash) => {
            let auth = &normalized[..slash];
            let rest = &normalized[slash..];
            let host_part = auth.rsplit('@').next().unwrap_or(auth);
            format!("{host_part}{rest}")
        }
        None => return None,
    };

    let slash = without_user.find('/')?;
    let host_port = without_user[..slash].to_ascii_lowercase();
    let path_raw = without_user[slash + 1..].trim_matches('/');
    let path_no_query = path_raw.split(['?', '#']).next().unwrap_or(path_raw);
    let path_trimmed = path_no_query
        .strip_suffix(".git")
        .or_else(|| path_no_query.strip_suffix(".GIT"))
        .unwrap_or(path_no_query)
        .trim_matches('/');

    let parts: Vec<&str> = path_trimmed.split('/').collect();
    if parts.len() < 2
        || parts
            .iter()
            .any(|p| p.is_empty() || *p == "." || *p == ".." || p.contains('\\'))
    {
        return None;
    }
    let host_only = host_port.split(':').next().unwrap_or(&host_port);
    if host_only.is_empty() {
        return None;
    }
    if host_only == "github.com" && parts.len() != 2 {
        return None;
    }
    let provider = if host_only == "github.com" {
        "github"
    } else {
        "gitlab"
    };
    Some(RemoteInfo {
        host: host_port,
        project: parts.join("/"),
        provider,
    })
}

pub(crate) fn branch_url(remote: &RemoteInfo, branch: &str) -> String {
    let encoded_project = encode_project_path(&remote.project);
    let encoded_branch = encode_project_path(branch);
    if remote.provider == "github" {
        format!("https://{}/{encoded_project}/tree/{encoded_branch}", remote.host)
    } else {
        format!(
            "https://{}/{encoded_project}/-/tree/{encoded_branch}",
            remote.host
        )
    }
}

pub(crate) fn review_request_url(remote: &RemoteInfo, id: u64) -> String {
    let encoded_project = encode_project_path(&remote.project);
    if remote.provider == "github" {
        format!("https://{}/{encoded_project}/pull/{id}", remote.host)
    } else {
        format!(
            "https://{}/{encoded_project}/-/merge_requests/{id}",
            remote.host
        )
    }
}

fn find_cli(name: &str) -> PathBuf {
    #[cfg(target_os = "windows")]
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let candidate = PathBuf::from(local)
            .join("Programs")
            .join(name)
            .join(format!("{name}.exe"));
        if candidate.is_file() {
            return candidate;
        }
    }
    PathBuf::from(name)
}

fn format_cli_error(provider: &str, stderr: &str, not_found: bool) -> String {
    let cli = if provider == "github" { "gh" } else { "glab" };
    if not_found {
        return format!("未找到 {cli}，请安装并登录后重试。");
    }
    let lower = stderr.to_ascii_lowercase();
    if lower.contains("401")
        || lower.contains("403")
        || lower.contains("unauthorized")
        || lower.contains("forbidden")
        || lower.contains("not logged")
        || lower.contains("authenticate")
    {
        return format!("认证失败或权限不足，请检查 {cli} 登录状态。");
    }
    if lower.contains("404") || lower.contains("not found") {
        return "找不到远程项目，或当前账号没有访问权限。".into();
    }
    format!("无法读取合并请求，请检查 {cli} 登录状态、远程地址和网络。")
}

pub(crate) fn list_review_requests(remotes: &[(String, String)]) -> Vec<Value> {
    let mut groups = Vec::new();
    for (name, url) in remotes {
        let Some(remote) = parse_remote_url(url) else {
            groups.push(json!({
                "name": name,
                "host": "",
                "project": "",
                "provider": "gitlab",
                "items": [],
                "error": "无法解析此远程地址。"
            }));
            continue;
        };
        let is_github = remote.provider == "github";
        let cli_name = if is_github { "gh" } else { "glab" };
        let endpoint = if is_github {
            let p = encode_project_path(&remote.project);
            format!("repos/{p}/pulls?state=all&per_page=100")
        } else {
            let p = percent_encode_segment(&remote.project);
            format!("projects/{p}/merge_requests?scope=all&state=all&per_page=100")
        };
        let mut cmd = Command::new(find_cli(cli_name));
        cmd.args(["api", "--hostname", &remote.host, &endpoint])
            .env("GH_PROMPT_DISABLED", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GCM_INTERACTIVE", "Never")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(target_os = "windows")]
        cmd.creation_flags(CREATE_NO_WINDOW);

        match cmd.output() {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                groups.push(json!({
                    "name": name,
                    "host": remote.host,
                    "project": remote.project,
                    "provider": remote.provider,
                    "items": [],
                    "error": format_cli_error(remote.provider, "", true)
                }));
            }
            Err(_) => {
                groups.push(json!({
                    "name": name,
                    "host": remote.host,
                    "project": remote.project,
                    "provider": remote.provider,
                    "items": [],
                    "error": format_cli_error(remote.provider, "", false)
                }));
            }
            Ok(out) if !out.status.success() => {
                let stderr = String::from_utf8_lossy(&out.stderr);
                groups.push(json!({
                    "name": name,
                    "host": remote.host,
                    "project": remote.project,
                    "provider": remote.provider,
                    "items": [],
                    "error": format_cli_error(remote.provider, &stderr, false)
                }));
            }
            Ok(out) => {
                let items = match serde_json::from_slice::<Value>(&out.stdout) {
                    Ok(Value::Array(arr)) => arr
                        .into_iter()
                        .filter_map(|x| map_review_item(&x, is_github))
                        .collect::<Vec<_>>(),
                    _ => Vec::new(),
                };
                groups.push(json!({
                    "name": name,
                    "host": remote.host,
                    "project": remote.project,
                    "provider": remote.provider,
                    "items": items
                }));
            }
        }
    }
    groups
}

fn map_review_item(x: &Value, is_github: bool) -> Option<Value> {
    let id = if is_github {
        x.get("number").and_then(Value::as_u64)?
    } else {
        x.get("iid").and_then(Value::as_u64)?
    };
    let state = if is_github {
        match x.get("state").and_then(Value::as_str).unwrap_or("") {
            "open" => "open",
            _ if x.get("merged_at").is_some_and(|v| !v.is_null()) => "merged",
            _ => "closed",
        }
    } else {
        match x.get("state").and_then(Value::as_str).unwrap_or("") {
            "opened" => "open",
            s => s,
        }
    };
    let author = if is_github {
        x.get("user")
            .and_then(|u| u.get("login"))
            .and_then(Value::as_str)
            .unwrap_or("")
    } else {
        x.get("author")
            .and_then(|u| u.get("username"))
            .and_then(Value::as_str)
            .unwrap_or("")
    };
    let source = if is_github {
        x.get("head")
            .and_then(|h| h.get("ref"))
            .and_then(Value::as_str)
            .unwrap_or("")
    } else {
        x.get("source_branch").and_then(Value::as_str).unwrap_or("")
    };
    let target = if is_github {
        x.get("base")
            .and_then(|h| h.get("ref"))
            .and_then(Value::as_str)
            .unwrap_or("")
    } else {
        x.get("target_branch").and_then(Value::as_str).unwrap_or("")
    };
    let draft = x
        .get("draft")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || x.get("work_in_progress")
            .and_then(Value::as_bool)
            .unwrap_or(false);
    Some(json!({
        "id": id,
        "title": x.get("title").and_then(Value::as_str).unwrap_or(""),
        "state": state,
        "draft": draft,
        "author": author,
        "source": source,
        "target": target,
        "updatedAt": x.get("updated_at").and_then(Value::as_str).unwrap_or(""),
    }))
}

pub(crate) fn ensure_inside_repo(root: &str, rel_file: &str) -> Result<PathBuf, String> {
    let root_canon = fs::canonicalize(root).map_err(|e| format!("无法访问仓库目录：{e}"))?;
    let candidate = root_canon.join(rel_file);
    if !candidate.exists() {
        return Ok(candidate);
    }
    let full = fs::canonicalize(&candidate).map_err(|e| format!("无法解析文件路径：{e}"))?;
    if !full.starts_with(&root_canon) {
        return Err("无法访问仓库外的文件。".into());
    }
    Ok(full)
}

pub(crate) fn decode_text_limit(bytes: &[u8]) -> Result<String, String> {
    if bytes.len() > TEXT_LIMIT {
        return Err("文件超过 1 MB，无法预览。".into());
    }
    if bytes.contains(&0) {
        return Err("二进制文件无法预览。".into());
    }
    String::from_utf8(bytes.to_vec()).map_err(|_| "文件不是有效的 UTF-8 文本，无法预览。".into())
}

pub(crate) fn preview_mime(file: &str) -> Option<&'static str> {
    let ext = Path::new(file).extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        "svg" => Some("image/svg+xml"),
        "pdf" => Some("application/pdf"),
        _ => None,
    }
}

pub(crate) fn read_preview_file(full: &Path) -> Result<Option<Vec<u8>>, String> {
    if !full.exists() {
        return Ok(None);
    }
    let meta = fs::metadata(full).map_err(|e| e.to_string())?;
    if !meta.is_file() || meta.len() as usize > PREVIEW_LIMIT {
        return Err("文件不是普通文件或超过 20 MB，无法预览。".into());
    }
    fs::read(full).map(Some).map_err(|e| e.to_string())
}

pub(crate) fn move_to_recycle_bin(full: &Path) -> Result<(), String> {
    if !full.exists() {
        return Err("文件不存在或已被移除。".into());
    }
    #[cfg(target_os = "windows")]
    {
        let escaped = full.to_string_lossy().replace('\'', "''");
        let script = if full.is_dir() {
            format!(
                "Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory('{escaped}', 'OnlyErrorDialogs', 'SendToRecycleBin')"
            )
        } else {
            format!(
                "Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile('{escaped}', 'OnlyErrorDialogs', 'SendToRecycleBin')"
            )
        };
        let out = Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-STA", "-Command", &script])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .map_err(|e| format!("无法调用回收站：{e}"))?;
        if !out.status.success() {
            let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(if msg.is_empty() {
                "移入回收站失败。".into()
            } else {
                msg
            });
        }
        return Ok(());
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = full;
        Err("当前平台暂不支持移入系统回收站。".into())
    }
}

pub(crate) fn pick_folder_dialog() -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        let script = "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = '选择本地 Git 仓库'; $d.ShowNewFolderButton = $false; if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Write-Output $d.SelectedPath }";
        let out = Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-STA", "-Command", script])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .map_err(|e| format!("无法打开文件夹选择器：{e}"))?;
        if !out.status.success() {
            return Err("打开文件夹选择器失败。".into());
        }
        let chosen = String::from_utf8_lossy(&out.stdout).trim().to_string();
        return Ok(if chosen.is_empty() { None } else { Some(chosen) });
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("当前平台暂不支持原生文件夹选择器。".into())
    }
}

pub(crate) fn pick_logo_dialog() -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        let script = "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.OpenFileDialog; $d.Title = '选择仓库 Logo'; $d.Filter = '图片文件 (*.png;*.svg;*.jpg;*.jpeg;*.webp;*.ico)|*.png;*.svg;*.jpg;*.jpeg;*.webp;*.ico'; if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Write-Output $d.FileName }";
        let out = Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-STA", "-Command", script])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .map_err(|e| format!("无法打开文件选择器：{e}"))?;
        if !out.status.success() {
            return Err("打开文件选择器失败。".into());
        }
        let chosen = String::from_utf8_lossy(&out.stdout).trim().to_string();
        return Ok(if chosen.is_empty() { None } else { Some(chosen) });
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("当前平台暂不支持原生文件选择器。".into())
    }
}
