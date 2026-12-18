# 跨仓库清理 CLI

CLI、独立桌面版和 HD 插件共用清理审查与执行核心。新命令只处理明确给出的项目或发现目录；不会清理会话，也不会迁移或删除独立克隆。

## 扫描与计划

```sh
git-branch-manager cleanup-scan --project /work/a --project /work/b --root /work --depth 3 --prs --json
git-branch-manager cleanup-plan --project /work/a --root /work --scope local --prs --json > plan.json
```

`--project` 和 `--root` 可重复。发现深度默认为 3，最大为 8；跳过 `.git`、`node_modules` 与符号链接，最多遍历 10000 个目录。实际遇到被排除的 `node_modules` 或符号链接、读取错误或数量上限时，发现范围标为不完整并阻止执行；可改为明确列出需审查的项目。不能推断未发现的检出不存在。`--keep PATH` 可重复，为不同远端的独立克隆指定保留路径；同一远端只能选一个。

`--prs` 使用已有的 `gh` / `glab` 登录读取各远端合并请求。扫描可不启用；对于网络远端，生成可执行计划需要成功核实 PR。无法核实远端、默认分支、工作树或 PR 时保留相关候选。自动发现同一远端但不同 Git common 目录的独立克隆，分别列出工作区状态、引用、标签、stash、hooks 和配置键；配置值及未被引用的提交未证明相同，因此独立克隆不会自动删除。被工作树占用且活动状态未知的候选在跨仓库计划中被阻止。如果已关注仓库不可访问，无法确认其关联时批量执行会暂停。

计划的 `schema` 为 `git-branch-manager.plan.v1`，包含项目、稳定候选 ID、基准和引用 OID、阻止原因及 `worktree` → `local` → `remote` 步骤。`scan` 的 schema 为 `git-branch-manager.scan.v1`。计划本身不执行操作。文件中可能包含本地路径和分支名，对外分享前请检查。

## 明确选择后执行

```sh
git-branch-manager cleanup-execute --plan plan.json --id 'git:...' --scope local --yes --json
git-branch-manager cleanup-execute --plan plan.json --id 'git:...' --scope both --remote origin --yes --json
```

每个 `--id` 必须来自该计划；可重复 `--id` 选择多个候选。范围必须与计划一致。`remote` 和 `both` 必须单独给出一个或多个 `--remote NAME`，并且用户需明确授权。`--yes` 表示调用者确认计划所列目标和范围；桌面界面仍要求确认，远端另有确认。执行前重新检查候选、默认分支、OID、合并关系、工作树、所有远端及适用的 PR。发现范围发生变化、关联项目身份不明、引用变化或被占用时跳过，其他可证明独立的候选继续执行。

本地先于远端；如果远端保护或 hook 拒绝，已完成的本地步骤不会自动撤销。逐项结果包括 `succeeded`、`skipped` 或 `failed`、已完成步骤、脱敏诊断和恢复建议。不要自动重试被拒绝的操作，也不要绕过 Git hooks。CLI 可读取 UTF-8（含 BOM）或 UTF-16LE 的 JSON 计划文件，适用于 Windows PowerShell 重定向。

不同独立克隆之间没有跨进程全局锁；其他程序仍可能在复核后切换分支或改变文件。请避免并行修改正在清理的项目，并在操作后检查报告。配置键和 hook 名称可供比较，但配置值、hook 内容和未被引用的提交未证明相同。

旧版 HD 的关联会话清理执行入口暂不可用，避免在未完成统一审查时归档会话；可在本工具的跨仓库清理面板重新审查 Git 分支。此面板不会归档会话。

## 状态与退出码

`--json` 将机器可读结果写到 stdout，诊断写到 stderr。退出码：`0` 完成且无未知项目或失败/跳过项；`1` 运行错误；`2` 参数错误；`3` 扫描不完整或执行项被跳过/失败；`130` 中断。状态未知不代表安全；完成的远端删除不保证可撤销。
