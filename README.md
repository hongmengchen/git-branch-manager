<p align="center">
  <img src="assets/icon.svg" width="88" height="88" alt="Git Branch Manager Logo">
</p>

<h1 align="center">Git Branch Manager</h1>

<p align="center">集中管理多个仓库，查看分支与工作区变更，定时快进同步。</p>

<p align="center">
  <a href="https://github.com/hongmengchen/git-branch-manager/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/hongmengchen/git-branch-manager?color=bc492b&amp;label=release"></a>
  <a href="https://github.com/hongmengchen/git-branch-manager/actions/workflows/ci.yml"><img alt="Windows CI" src="https://github.com/hongmengchen/git-branch-manager/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-bc492b"></a>
</p>

<p align="center">
  <a href="https://github.com/hongmengchen/git-branch-manager/releases/latest"><strong>下载 Windows x64 安装包</strong></a> · <a href="https://github.com/hongmengchen/harness-desk">在 Harness Desk 中使用</a> · <a href="https://github.com/hongmengchen/git-branch-manager/issues/new/choose">反馈问题</a> · <a href="CONTRIBUTING.md">参与贡献</a>
</p>

![Git Branch Manager 分支与清理建议](docs/screenshot.png)

*当前界面截图，展示隔离的示例数据。* · [品牌资产](docs/brand/README.md)

## 终端和脚本

下载 [Windows x64 通用包](https://github.com/hongmengchen/git-branch-manager/releases/latest/download/git-branch-manager-plugin.zip)，对照 SHA256SUMS.txt 校验后解压。独立终端需要 Node.js 24，可直接运行同名 .cmd。Desk 内的 TUI 也需要 PATH 中的 Node.js 24。安装桌面应用仍可使用原安装器。

```powershell
node cli.cjs --help
node cli.cjs branches --project . --json
node cli.cjs tui
```

支持 repos、branches、changes、worktrees、status，也支持 Agent 显式配置和同步已登记的仓库：

```sh
git-branch-manager add --project /work/repo --branch main --minutes 15 --yes --json
git-branch-manager start --project /work/repo --branch main --minutes 15 --yes --json
git-branch-manager status --project /work/repo --json
git-branch-manager stop --project /work/repo --yes --json
```

`configure --project DIR --branch NAME [--minutes N] --yes` 修改配置；`sync --project DIR [--branch NAME] --yes` 执行一次检查，指定新分支时也会保存配置。同步仅快进，遵循该仓库在同步概览中的本地变更设置；分叉或目标分支被其他工作树使用时跳过。`start` 启动定时同步并保持后台 worker，`stop` 停止后续检查，不终止已开始的检查。worker 异常退出或系统重启后，CLI 查询不会自动恢复定时器；可重新执行 `start` 或打开桌面工具恢复。清理仍通过下述计划逐项复核。

TUI 用方向键选择、Enter 查看、Esc 返回、q 退出。普通命令不提示输入，`--json` 只向 stdout 输出结果。错误写入 stderr，退出码 0 表示成功、1 表示执行失败、2 表示用法错误、3 表示结果含未知、跳过或失败项、130 表示取消。取消等待不会撤销已提交给共享后台的操作。

## 审查清理（1.3 起）

在「分支 → 清理建议」手动扫描，或按仓库开启定期检查。扫描会查询已配置远端，不会自动拉取、同步或删除。仅在可信项目中使用。缺少 origin 默认分支的最新提交时，先按项目流程获取引用。

- **已合并**要求本地和所有同名远端分支均已进入 origin 默认分支的提交历史。优先展示已失去上游、仅本地、附带干净工作树和长期落后的候选。最近提交时间不能代表最近使用时间。
- **需复核**包括与主线最近 256 个第一父提交中某棵树相同的分支，以及至少 30 天没有新提交但仍有独有内容的分支。快照相同只能提示可能压缩合并。此组不提供删除。
- **已保护**包括默认分支、配置的同步目标、主工作树或当前工作树、锁定或异常工作树、包含修改或未跟踪或忽略文件的工作树，以及其他无法确认已合并的引用。干净的分离工作树可单独列为候选。

**多个远端。** 某个远端失败时仍显示其他远端的扫描结果。展开「远程管理」可查看各远端的检查时间、默认分支和分支数量，选择单独重试。错误只显示分类和 HTTP 状态码。在当前后台进程中保留上次成功结果，失败远端的旧分支列表标记为过期。单独重试最多复用其他地址未变化的五分钟内成功快照。

无法核实所有默认分支时，已合并列表只表示可读取的引用已合并，分支项仅供查看，不据此判断上游消失。可独立复核的分离工作树仍可审查。缺少 origin 基准时全部清理停用，上次完整结果仅供查看。执行前始终绕过缓存重新核对。CLI 的 partial 与 unavailableRemotes 标识不完整扫描，readOnly 项不可用于删除。

默认仅选本地项。被关联工作树占用的分支和工作树活动状态无法可靠确认，默认保留；即使文件干净，也不会自动移除目录。勾选「包含远端」会清空之前的选择，审查时请核对所有同名远端。最终系统确认默认取消。执行前重新比对基准、引用和工作树，远端逐条带预期提交校验，本地使用 `git branch -d`，不会强制清除文件。按工作树、本地分支、远端顺序执行；远端拒绝时已完成的本地步骤不会自动回滚。

跨仓库审查可通过分支页的「跨仓库清理」或 [CLI](docs/cleanup-cli.md) 使用。GitHub 仓库身份通过仓库 ID 核实，重命名后的独立克隆也参与占用检查。计划默认只读；独立克隆和活动状态未知的工作树不会自动删除。Agent 使用说明随包提供在 `skills/git-branch-manager-use/SKILL.md`，不会自动安装。

任务抽屉显示当前目录、命令和按候选计算的处理进度。点击「转到后台」或按 Esc 收起，在侧栏重新打开。失败和部分完成都计入已处理，展开查看每步耗时、退出码、本地 pre-push 拦截或服务端拒绝原因。点击失败项的复制图标可复制目录、命令、诊断和已记录的输出。进程意外中断后请重新扫描，工具不自动重试。最近 20 批记录保存在 `%LOCALAPPDATA%\hmck\git-branch-manager\cleanup-tasks.json`，包含本机路径、引用名和截断的错误信息。已过滤常见地址与凭据格式，对外分享前仍请检查。

### Codex 和其他 Agent

通用包和 npm 包带有可选 [git-branch-manager-use 技能](skills/git-branch-manager-use/SKILL.md)。可将其目录复制到 `~/.codex/skills/`，确保 1.3 及以上命令在 PATH 中，或直接指定通用包的 cli.cjs。TUI 选中仓库按 `x` 查看建议，`t` 查看任务，`r` 刷新。

```powershell
node cli.cjs review --project . --limit 5 --json
node cli.cjs review --page 2 --limit 5 --json
node cli.cjs review --project . --id "branch:feature/example" --json
node cli.cjs tasks --json
node cli.cjs tasks --id "<任务 ID>" --json
```

`review` 省略项目时检查关注列表，空列表回退到当前目录。`schema: 1` 返回每仓库的基准、分类计数、`more` 和精简的 `items`，每项目默认 8 项，最大 100。优先返回已合并和待复核项，`--search` 或 `--id` 可查保护原因。多项目部分失败会在相应报告标明 `error`。`age` 为提交距今天数，`behind` 为同名引用最小落后数。`tasks` 不带 ID 只列摘要。两条命令只读，不启动定时同步，也不提供删除开关。

设计参考 [Worktrunk](https://worktrunk.dev/remove/)、[LazyWorktree](https://github.com/chmouel/lazyworktree/blob/main/docs/cli/cleanup.md) 和 [Git push 逐引用输出](https://git-scm.com/docs/git-push)。

## 使用

需要 Git for Windows 和 Windows PowerShell。同步只做快进，分支分叉或其他工作树正在使用目标分支时跳过。清理候选会在操作前复核，请仔细核对确认框。关闭窗口后托盘继续工作，退出最后一个客户端后停止调度。

每个仓库可以单独设置目标分支和同步间隔。分支列表展示本地和远程分支及领先、落后提交数，工作区支持查看差异和文件预览。

### 保留本地变更同步

默认情况下，当前检出的目标分支有本地变更时会跳过快进。停止定时同步后，可在「同步概览」打开「有本地变更时允许无冲突同步」。立即检查和定时同步都使用该设置。Git 能直接快进时会保留本地变更，可能覆盖本地文件时会跳过。不会自动搁置、强制覆盖或尝试合并同一文件的不同段落。

### 丢弃工作区变更

在「工作区变更」中可逐个操作，也可勾选后批量丢弃。确认前请核对文件列表。

- 已跟踪文件恢复为暂存区版本，包括恢复误删的文件。未暂存的改动无法撤销。
- 未跟踪文件移入 Windows 回收站。无法回收时报告失败，保留原文件。
- 仅已暂存的文件不会被批量丢弃。可先点「取消暂存」，再复核工作区变更。

仓库列表、标题和同步概览可显示项目 Logo。工具会从仓库根目录及常见的 `assets`、`public`、`src/assets`、`docs` 目录识别 `logo` 或 `icon` 图片，也支持常见的 `favicon`；在同步概览中可为每个仓库选择其他本地图片，或恢复自动识别。支持 SVG、PNG、WebP、JPEG、GIF 和 ICO，大小不超过 512 KB；SVG 不支持脚本或外部资源。图片未找到或不可显示时使用默认图标。手动选择只保存图片路径，移动或删除图片后需重新选择，不会修改仓库文件。

「合并请求」页面按远程显示 GitHub PR 和 GitLab MR，可查看进行中、已合并或已关闭的请求。查询只读，使用本机 `gh` 或 `glab` 的现有登录状态，支持自建 GitLab 和多级项目；未登录或权限不足时按远程提示。打开请求会在浏览器访问对应项目，不会合并或关闭请求。GitHub Enterprise 和其他托管平台暂未识别。

在最新版本的 Assets 中选择名称含 `Setup` 的 `.exe`，安装到当前账户，从开始菜单打开。在设置中选择外观、检查更新和下载新版本。可从 Windows 已安装的应用中卸载。Release 同时包含 SHA256SUMS.txt 和供 Desk 自动加载的插件包。

独立版和 Desk 插件运行同一套页面与后台，共用 `~/.config/hmck/git-branch-manager/settings.json`。同一用户的两个入口连接同一命名管道，插件版本不一致时请完全退出另一应用后重试。首次启动在没有新配置时从旧版 Branch Sync 导入仓库及定时状态。升级前请退出旧版。

## 开发

### 分支 v2

桌面端使用 Rust、Tauri 2 和 TypeScript。需要 Windows x64、Node.js 24 与 pnpm 11.27.0。在本仓执行 `pnpm install --frozen-lockfile` 和 `pnpm run plugin:v2`。原生服务使用 Rust。分支列表按需渲染，定时同步继续在后台运行。插件接口和共享组件从 [Harness Core 的桌面技术栈说明](https://github.com/hongmengchen/harness-core/blob/main/v2/STACK.md) 同步。完整打包和隔离测试按 [v2 构建指南](https://github.com/hongmengchen/harness-core/blob/main/v2/BUILD.md) 执行。

### 旧版 Electron 兼容构建

共享运行代码由锁定版本的 Harness Core 生成。修改清理规则请编辑 `electron/cleanup.cjs`，进度展示位于 `src/task-progress.tsx`。日常扫描可批量比较提交，删除前仍会单独核验。

Windows x64，Node.js 24。依次执行 `pnpm install --frozen-lockfile`、`pnpm test`、`pnpm run build`、`pnpm run smoke`，然后用 `pnpm start` 打开。`pnpm run dist` 生成安装包，`pnpm run plugin` 只打包插件。版本写入 package.json 和 plugin.json，同步锁文件。推送对应 v 版本标签触发 Windows 测试与发布。

业务代码在 src 和 electron，runtime 是宿主协议 v1 的独立运行层快照。插件协议见 [开发指南](https://github.com/hongmengchen/harness-desk/blob/main/PLUGINS.md)。

## 构建依赖

使用 Node.js 24 和 pnpm 11.27.0，保留仓库的 pnpm-workspace.yaml。项目显式声明所需的 peer 依赖，跳过未使用的 Squirrel.Windows 打包链。lockfile 固定 NSIS 使用的 ASAR、glob、tar 和 minimatch 修复版本。升级 electron-builder 时复核 overrides 和应用所需的 peer 依赖，运行 `pnpm audit` 和 Windows 工作流。该工作流会校验 latest.yml 中的版本、安装包名称与 SHA512 以及增量更新文件。

## 相关项目

[Harness Desk](https://github.com/hongmengchen/harness-desk) · [Harness Sessions](https://github.com/hongmengchen/harness-sessions) · [Skill Stats](https://github.com/hongmengchen/skill-stats)

## 开源许可

本项目采用 [MIT License](LICENSE)。第三方依赖遵循各自的许可证。

发布统一使用 [Release channels](.github/workflows/release.yml)。参见 [渠道和版本规则](https://github.com/hongmengchen/harness-desk/blob/main/distribution/README.md)。

## 关联清理

在 Harness Desk 1.4+ 中启用 Harness Sessions 1.8+，从分支列表或清理候选进入关联审查。临时仓库不会加入同步配置。共享工作树需要全组选中，远端逐项选择和单独确认。已归档会话也参与检查。遇到保护条件请先处理原因，不会使用强制删除。

仓库标题栏的“打开方式”可在文件管理器、终端或 VS Code 中打开当前仓库；分支列表中有工作树的分支也可打开对应目录。此功能目前支持 Windows。
