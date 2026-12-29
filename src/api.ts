import { operations as rpc } from '../v2/api'
import type { BranchResult, CleanupTask, GitState } from '../v2/api/client'
import { readOnce } from './hd/reads'

type Events = {
  state: GitState
  'cleanup-progress': { items: CleanupTask[]; warning: string }
  'branch-index': { folder: string; base: string; result: BranchResult }
  project: string | { project: string }
  visibility: boolean
}
type Linked = { folder: string; id?: string }
type Migration = { id: string; name: string; count: number; unit: string; paths?: string[] }
declare global {
  interface Window {
    desk: {
      invoke(method: string, ...args: unknown[]): Promise<unknown>
      on<K extends keyof Events>(event: K, callback: (value: Events[K]) => void): () => void
      linked?: (
        kind: 'counts' | 'review',
        data: Linked,
      ) => Promise<Record<string, { total: number; active: number }>>
      previewImport?: () => Promise<Migration[]>
      importLegacy?: (ids: string[]) => Promise<string>
    }
  }
}

export function ipcMessage(error: unknown) {
  return String(error instanceof Error ? error.message : (error ?? '操作失败')).replace(
    /^Error invoking remote method '[^']+': Error: /,
    '',
  )
}
const listen =
  <K extends keyof Events>(name: K) =>
  (callback: (value: Events[K]) => void) =>
    window.desk.on(name, callback)

export const api = {
  initial: () => readOnce(['git-branch-manager', 'initial'], rpc.initial),
  choose: rpc.choose,
  inspect: (path: string) => readOnce(['git-branch-manager', 'inspect', path], () => rpc.inspect(path)),
  repoLogos: rpc['repo-logos'],
  chooseRepoLogo: rpc['choose-repo-logo'],
  resetRepoLogo: rpc['reset-repo-logo'],
  branches: (path: string, base: string, force: boolean) =>
    readOnce(['git-branch-manager', 'branches', path, base, force], () => rpc.branches(path, base, force)),
  openBranch: rpc['open-branch'],
  reviewRequests: rpc['review-requests'],
  openReviewRequest: rpc['open-review-request'],
  onBranchIndex: listen('branch-index'),
  cleanupToggle: rpc['cleanup-toggle'],
  cleanupRefresh: rpc['cleanup-refresh'],
  cleanupConfirm: rpc['cleanup-confirm'],
  cleanupPlan: rpc['cleanup-plan-v2'],
  cleanupExecute: rpc['cleanup-execute-v2'],
  cleanupCopyReport: rpc['cleanup-report-copy'],
  tasks: rpc['cleanup-log'],
  onProgress: listen('cleanup-progress'),
  configure: rpc.configure,
  remove: rpc.remove,
  toggle: rpc.toggle,
  sync: (path: string, manual = false) => (manual ? rpc.sync(path, { manual: true }) : rpc.sync(path)),
  changes: rpc.changes,
  changeContent: rpc['change-content'],
  changeAction: rpc['change-action'],
  trashBatch: rpc['trash-batch'],
  onState: listen('state'),
}
