// Generated from OpenAPI by harness-core. Keep positional IPC callers type-safe.
import * as client from './client'
export const operations = {
  "initial": (caller?: Parameters<typeof client.callInitial>[0]["caller"]) => client.callInitial({ caller }),
  "git.import": (repos: Parameters<typeof client.callGitImport>[0]["repos"]) => client.callGitImport({ repos }),
  "choose": (folder?: Parameters<typeof client.callChoose>[0]["folder"]) => client.callChoose({ folder }),
  "repo-logos": () => client.callRepoLogos(),
  "choose-repo-logo": (path: Parameters<typeof client.callChooseRepoLogo>[0]["path"]) => client.callChooseRepoLogo({ path }),
  "reset-repo-logo": (path: Parameters<typeof client.callResetRepoLogo>[0]["path"]) => client.callResetRepoLogo({ path }),
  "inspect": (path: Parameters<typeof client.callInspect>[0]["path"]) => client.callInspect({ path }),
  "branches": (path: Parameters<typeof client.callBranches>[0]["path"], base: Parameters<typeof client.callBranches>[0]["base"], force?: Parameters<typeof client.callBranches>[0]["force"]) => client.callBranches({ path, base, force }),
  "open-branch": (path: Parameters<typeof client.callOpenBranch>[0]["path"], remote: Parameters<typeof client.callOpenBranch>[0]["remote"], name: Parameters<typeof client.callOpenBranch>[0]["name"]) => client.callOpenBranch({ path, remote, name }),
  "review-requests": (path: Parameters<typeof client.callReviewRequests>[0]["path"]) => client.callReviewRequests({ path }),
  "open-review-request": (path: Parameters<typeof client.callOpenReviewRequest>[0]["path"], remote: Parameters<typeof client.callOpenReviewRequest>[0]["remote"], id: Parameters<typeof client.callOpenReviewRequest>[0]["id"]) => client.callOpenReviewRequest({ path, remote, id }),
  "cleanup-toggle": (path: Parameters<typeof client.callCleanupToggle>[0]["path"], enabled: Parameters<typeof client.callCleanupToggle>[0]["enabled"]) => client.callCleanupToggle({ path, enabled }),
  "cleanup-refresh": (path: Parameters<typeof client.callCleanupRefresh>[0]["path"], remote?: Parameters<typeof client.callCleanupRefresh>[0]["remote"]) => client.callCleanupRefresh({ path, remote }),
  "cleanup-confirm": (path: Parameters<typeof client.callCleanupConfirm>[0]["path"], ids: Parameters<typeof client.callCleanupConfirm>[0]["ids"], scanId: Parameters<typeof client.callCleanupConfirm>[0]["scanId"], remote?: Parameters<typeof client.callCleanupConfirm>[0]["remote"]) => client.callCleanupConfirm({ path, ids, scanId, remote }),
  "cleanup-log": (id: Parameters<typeof client.callCleanupLog>[0]["id"]) => client.callCleanupLog({ id }),
  "cleanup-review": (paths: Parameters<typeof client.callCleanupReview>[0]["paths"]) => client.callCleanupReview({ paths }),
  "cleanup-scan-v2": (projects: Parameters<typeof client.callCleanupScanV2>[0]["projects"], options?: Parameters<typeof client.callCleanupScanV2>[0]["options"]) => client.callCleanupScanV2({ projects, options }),
  "cleanup-plan-v2": (projects: Parameters<typeof client.callCleanupPlanV2>[0]["projects"], options: Parameters<typeof client.callCleanupPlanV2>[0]["options"], scope?: Parameters<typeof client.callCleanupPlanV2>[0]["scope"]) => client.callCleanupPlanV2({ projects, options, scope }),
  "cleanup-execute-v2": (plan: Parameters<typeof client.callCleanupExecuteV2>[0]["plan"], options: Parameters<typeof client.callCleanupExecuteV2>[0]["options"]) => client.callCleanupExecuteV2({ plan, options }),
  "cleanup-report-copy": (id: Parameters<typeof client.callCleanupReportCopy>[0]["id"]) => client.callCleanupReportCopy({ id }),
  "changes": (path: Parameters<typeof client.callChanges>[0]["path"]) => client.callChanges({ path }),
  "change-content": (path: Parameters<typeof client.callChangeContent>[0]["path"], file: Parameters<typeof client.callChangeContent>[0]["file"], side: Parameters<typeof client.callChangeContent>[0]["side"]) => client.callChangeContent({ path, file, side }),
  "change-action": (path: Parameters<typeof client.callChangeAction>[0]["path"], file: Parameters<typeof client.callChangeAction>[0]["file"], action: Parameters<typeof client.callChangeAction>[0]["action"], version?: Parameters<typeof client.callChangeAction>[0]["version"]) => client.callChangeAction({ path, file, action, version }),
  "trash-batch": (path: Parameters<typeof client.callTrashBatch>[0]["path"], files: Parameters<typeof client.callTrashBatch>[0]["files"], versions?: Parameters<typeof client.callTrashBatch>[0]["versions"]) => client.callTrashBatch({ path, files, versions }),
  "configure": (config: Parameters<typeof client.callConfigure>[0]["config"]) => client.callConfigure({ config }),
  "remove": (path: Parameters<typeof client.callRemove>[0]["path"]) => client.callRemove({ path }),
  "toggle": (path: Parameters<typeof client.callToggle>[0]["path"], enabled?: Parameters<typeof client.callToggle>[0]["enabled"]) => client.callToggle({ path, enabled }),
  "sync": (path: Parameters<typeof client.callSync>[0]["path"], options?: Parameters<typeof client.callSync>[0]["options"]) => client.callSync({ path, options }),
  "terminal-query": (path: Parameters<typeof client.callTerminalQuery>[0]["path"], kind: Parameters<typeof client.callTerminalQuery>[0]["kind"]) => client.callTerminalQuery({ path, kind }),
  "terminal-sync": (path: Parameters<typeof client.callTerminalSync>[0]["path"], options?: Parameters<typeof client.callTerminalSync>[0]["options"]) => client.callTerminalSync({ path, options }),
  "terminal-add": (path: Parameters<typeof client.callTerminalAdd>[0]["path"], options?: Parameters<typeof client.callTerminalAdd>[0]["options"]) => client.callTerminalAdd({ path, options }),
  "terminal-start": (path: Parameters<typeof client.callTerminalStart>[0]["path"], changes?: Parameters<typeof client.callTerminalStart>[0]["changes"]) => client.callTerminalStart({ path, changes }),
  "terminal-stop": (path: Parameters<typeof client.callTerminalStop>[0]["path"]) => client.callTerminalStop({ path }),
  "git.cleanup.preview": (folder: Parameters<typeof client.callGitCleanupPreview>[0]["folder"], id: Parameters<typeof client.callGitCleanupPreview>[0]["id"]) => client.callGitCleanupPreview({ folder, id }),
  "git.cleanup.execute": (token: Parameters<typeof client.callGitCleanupExecute>[0]["token"], remotes: Parameters<typeof client.callGitCleanupExecute>[0]["remotes"]) => client.callGitCleanupExecute({ token, remotes }),
  "git.cleanup.roots": (folder: Parameters<typeof client.callGitCleanupRoots>[0]["folder"]) => client.callGitCleanupRoots({ folder }),
  "cleanup-copy": (id: Parameters<typeof client.callCleanupCopy>[0]["id"], index: Parameters<typeof client.callCleanupCopy>[0]["index"]) => client.callCleanupCopy({ id, index }),
  "open-project": (repo: Parameters<typeof client.callOpenProject>[0]["repo"], folder: Parameters<typeof client.callOpenProject>[0]["folder"], target: Parameters<typeof client.callOpenProject>[0]["target"]) => client.callOpenProject({ repo, folder, target })
} as const

export type Method = keyof typeof operations
export type Args<M extends Method> = Parameters<(typeof operations)[M]>
export type Result<M extends Method> = Awaited<ReturnType<(typeof operations)[M]>>
export function invoke<M extends Method>(method: M, ...args: Args<M>): Promise<Result<M>> {
  if (!Object.hasOwn(operations, method)) throw Error('Invalid plugin method')
  const call = operations[method] as (...args: Args<M>) => Promise<Result<M>>
  return call(...args)
}
