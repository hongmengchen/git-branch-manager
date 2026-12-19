# Git Branch Manager v2 服务

v1 保留原 Electron 构建和根清单。v2 通过 `v2/service.cjs` 向 Core 注册业务后端，包内需要 Core 的 `v2/server.cjs`、`runtime/service.cjs`、`runtime/worker.cjs` 和原有 CLI、业务目录、`sync.ps1`。主界面和 HD 复用同一页面。工具目录为 `HMCK_V2_ROOT/git-branch-manager`，缓存为其下的 `runtime`。服务不会自动导入旧版配置。

## 调度和原生操作

- 桌面就绪时调用 `initial`，同一个 worker 只恢复一次调度。后台托盘用返回的 `state` 初始化，随后监听 `state` 的 `jobs`、`repos` 和 `history`。索引和清理进度分别使用 `branch-index`、`cleanup-progress`。终端只读查询调用 `initial('terminal')`，不启动定时任务。
- v2 每次同步前保留旧进程映像版本检查，另核对当前用户 v1 后台的命名管道。只尝试连接，不发送业务指令，不修改端点或启动旧服务。旧服务在线或端点异常时暂停此次同步，旧端点文件存在且管道已关闭时可继续。v1 未参与 v2 的选主，检查不能阻止旧版在一次同步过程中重新启动，切换版本前应停止旧定时任务。
- 原生动作沿用 `directory`（仓库目录与 Logo 文件）、`confirm`、`copy`、`trash`、`external`。确认取消时不调用后续写操作。工作树打开动作复用 Core 的项目打开模块。

## 关联审查仅供查看

提交 `bc46bee` 禁用了直接调用旧单仓删除的执行路径。现有清理服务要求重新核对远端身份、其他检出、合并请求、同步保护、工作树内容和每个实际删除步骤。工作树未发现改动也不能证明它没有被进程占用。HD 的 `linked-archive` 和 `linked-check` 只核实关联会话，无法补足这项证据。先归档再尝试移除会留下不可自动回滚的部分结果。

v2 `git.cleanup.preview` 返回 `readOnly: true`、`block`、工作树和候选信息，不签发执行令牌。HD 应显示保护原因并禁用执行按钮。后端即使收到伪造的执行请求也会在任何确认、归档或删除前拒绝。需要处理 Git 资源时，使用现有跨仓库清理面板重新生成并复核计划。

## 性能与验证

分支页按基准提交批量读取 ahead/behind。旧 Git 或扫描期间移动的引用按原提交对回退并去重。跨仓库审查为各检出构建工作树和分支索引，复用当前仓库本轮扫描的计数，缺失的比较最多并行 4 个。执行前复核仍使用新读取的状态。

在 Node 24 与 Git 环境中运行 `node --test v2/*.test.cjs`。测试使用临时本地仓库、模拟 v1 管道、可控计时器和替代同步函数，不调用真实同步、回收站或会话归档。打包后可在 Core 的 `v2/verify.test.cjs` 中选择本工具验证服务生命周期。
