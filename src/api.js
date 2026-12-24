// Electron rejects with Error objects, Tauri can reject with a plain string.
export function ipcMessage(error) {
  return String(error?.message ?? error ?? '操作失败').replace(/^Error invoking remote method '[^']+': Error: /, '')
}

export const api = {
  initial: () => window.desk.invoke('initial'), choose: (...folder) => window.desk.invoke('choose', ...folder), inspect: path => window.desk.invoke('inspect', path),
  repoLogos: () => window.desk.invoke('repo-logos'), chooseRepoLogo: path => window.desk.invoke('choose-repo-logo',path), resetRepoLogo: path => window.desk.invoke('reset-repo-logo',path),
  branches: (path, base, force) => window.desk.invoke('branches', path, base, force), openBranch: (path, remote, name) => window.desk.invoke('open-branch', path, remote, name),
  reviewRequests: path => window.desk.invoke('review-requests',path), openReviewRequest: (path,remote,id) => window.desk.invoke('open-review-request',path,remote,id),
  onBranchIndex: callback => window.desk.on('branch-index', callback),
  cleanupToggle: (path, enabled) => window.desk.invoke('cleanup-toggle', path, enabled), cleanupRefresh: (path, ...remote) => window.desk.invoke('cleanup-refresh', path, ...remote), cleanupConfirm: (path, ids, scanId, remote) => window.desk.invoke('cleanup-confirm', path, ids, scanId, remote),
  cleanupPlan: (projects, options, scope) => window.desk.invoke('cleanup-plan-v2',projects,options,scope),
  cleanupExecute: (plan, options) => window.desk.invoke('cleanup-execute-v2',plan,options),
  cleanupCopyReport: id => window.desk.invoke('cleanup-report-copy',id),
  tasks: id => window.desk.invoke('cleanup-log', id),
  onProgress: callback => window.desk.on('cleanup-progress', callback),
  configure: config => window.desk.invoke('configure', config), remove: path => window.desk.invoke('remove', path), toggle: path => window.desk.invoke('toggle', path), sync: (path, manual = false) => manual ? window.desk.invoke('sync', path, { manual: true }) : window.desk.invoke('sync', path),
  changes: path => window.desk.invoke('changes', path), changeContent: (path, file, side) => window.desk.invoke('change-content', path, file, side),
  changeAction: (path, file, action) => window.desk.invoke('change-action', path, file, action),
  trashBatch: (path, files) => window.desk.invoke('trash-batch', path, files),
  onState: callback => window.desk.on('state', callback)
}
