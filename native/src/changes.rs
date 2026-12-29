use super::{arg, err, extras, Service};
use harness_native_plugin::Result;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    hash::{DefaultHasher, Hash, Hasher},
    path::Path,
};

const STALE: &str = "文件或暂存区已变化，请刷新并重新确认。";

struct Change<'a> {
    path: &'a str,
    original: &'a str,
    status: String,
    header: &'a str,
}

// Porcelain v2 includes HEAD/index modes and object IDs, so a changed index
// invalidates the confirmation even when the two status letters stay the same.
fn parse(raw: &str) -> Result<Vec<Change<'_>>> {
    let mut records = raw.split_terminator('\0');
    let mut rows = Vec::new();
    while let Some(record) = records.next() {
        let fields = match record.as_bytes().first() {
            Some(b'1') => 8,
            Some(b'2') => 9,
            Some(b'u') => 10,
            Some(b'?') => 1,
            _ => return Err("无法识别 Git 文件状态。".into()),
        };
        let path = record
            .splitn(fields + 1, ' ')
            .nth(fields)
            .filter(|s| !s.is_empty())
            .ok_or(STALE)?;
        let header = &record[..record.len() - path.len() - 1];
        let original = if fields == 9 {
            records.next().ok_or(STALE)?
        } else {
            path
        };
        let status = if fields == 1 {
            "??".to_string()
        } else {
            header.get(2..4).ok_or(STALE)?.replace('.', " ")
        };
        rows.push(Change {
            path,
            original,
            status,
            header,
        });
    }
    Ok(rows)
}

impl Change<'_> {
    fn version(&self, root: &str) -> Result<String> {
        let mut hash = DefaultHasher::new();
        (root, self.path, self.header).hash(&mut hash);
        if self
            .header
            .split(' ')
            .nth(2)
            .is_some_and(|s| s.starts_with('S'))
            || self.path.ends_with('/')
        {
            return Err("暂不支持目录或子模块。".into());
        }
        match fs::symlink_metadata(Path::new(root).join(self.path)) {
            Ok(meta) if meta.is_file() => {
                meta.len().hash(&mut hash);
                meta.modified().map_err(err)?.hash(&mut hash);
            }
            Ok(_) => return Err("仅支持普通文件。".into()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && self.status.contains('D') => {}
            Err(e) => return Err(err(e)),
        }
        Ok(format!("{:016x}", hash.finish()))
    }

    fn action(&self) -> Result<&'static str> {
        match self.status.as_str() {
            "??" => Ok("trash"),
            " M" | " D" | "MM" | "MD" | "AM" | "AD" | "TM" | "TD" => Ok("discard"),
            _ => Err("请选择未暂存的普通文件，冲突和重命名请在 Git 中处理。".into()),
        }
    }
}

impl Service {
    fn change_status(&self, root: &str) -> Result<String> {
        String::from_utf8(self.command(
            root,
            &["status", "--porcelain=v2", "-z", "--untracked-files=all"],
            true,
        )?)
        .map_err(err)
    }

    pub(super) fn changes(&self, folder: &str) -> Result<Value> {
        let root = self.root(folder)?;
        let raw = self.change_status(&root)?;
        let mut rows = Vec::new();
        for row in parse(&raw)? {
            rows.push(json!({
                "path": row.path, "original": row.original, "status": row.status,
                "version": row.version(&root).unwrap_or_default(),
            }));
        }
        Ok(Value::Array(rows))
    }

    fn apply_change(&self, root: &str, row: &Change, action: &str, version: &str) -> Result<()> {
        if row.version(root)? != version {
            return Err(STALE.into());
        }
        if action == "unstage" {
            if !matches!(
                row.status.as_str(),
                "M " | "MM" | "MD" | "A " | "AM" | "AD" | "D " | "T " | "TM" | "TD"
            ) {
                return Err(STALE.into());
            }
            self.command(
                root,
                &["--literal-pathspecs", "restore", "--staged", "--", row.path],
                false,
            )?;
        } else if row.action()? != action {
            return Err(STALE.into());
        } else if action == "trash" {
            // Only an exact, freshly listed untracked path may reach the shell.
            let full = extras::ensure_inside_repo(root, row.path)?;
            extras::move_to_recycle_bin(&full)?;
        } else {
            self.command(
                root,
                &[
                    "--literal-pathspecs",
                    "restore",
                    "--worktree",
                    "--",
                    row.path,
                ],
                false,
            )?;
        }
        Ok(())
    }

    pub(super) fn change_action(&mut self, args: &[Value], batch: bool) -> Result<Value> {
        let repo = self.repo(arg(args, 0)?)?;
        let root = self.root(&repo.path)?;
        let raw = self.change_status(&root)?;
        let rows = parse(&raw)?;
        if !batch {
            let file = arg(args, 1)?;
            let action = arg(args, 2)?;
            let version = arg(args, 3)?;
            let row = rows
                .iter()
                .find(|r| r.path == file && r.version(&root).as_deref() == Ok(version))
                .ok_or(STALE)?;
            self.apply_change(&root, row, action, version)?;
            let label = match action {
                "unstage" => "取消暂存",
                "trash" => "移入回收站",
                _ => "丢弃未暂存改动",
            };
            self.push_history(&repo.path, format!("工作区：{label} · {file}"));
            self.save()?;
            return Ok(json!(true));
        }

        let files = args.get(1).and_then(Value::as_array).ok_or(STALE)?;
        let versions = args.get(2).and_then(Value::as_array).ok_or(STALE)?;
        let mut seen = HashSet::new();
        if files.is_empty()
            || files.len() != versions.len()
            || files
                .iter()
                .any(|f| !f.is_string() || !seen.insert(f.as_str()))
        {
            return Err("请选择不同的文件并重新确认。".into());
        }
        let by_path: HashMap<_, _> = rows
            .iter()
            .filter(|r| r.action().is_ok())
            .map(|r| (r.path, r))
            .collect();
        let mut moved = Vec::new();
        let mut failed = Vec::new();
        for (file, version) in files.iter().zip(versions) {
            let apply = || -> Result<()> {
                let row = by_path.get(file.as_str().ok_or(STALE)?).ok_or(STALE)?;
                self.apply_change(&root, row, row.action()?, version.as_str().ok_or(STALE)?)
            };
            match apply() {
                Ok(()) => moved.push(file),
                Err(message) => failed.push(json!({ "file": file, "message": message })),
            }
        }
        self.push_history(
            &repo.path,
            format!(
                "工作区：已处理 {} 个文件，失败 {} 个。",
                moved.len(),
                failed.len()
            ),
        );
        self.save()?;
        Ok(json!({ "moved": moved, "failed": failed }))
    }
}
