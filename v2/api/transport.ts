// Generated from OpenAPI by harness-core. Never send plugin requests over HTTP.
const order: Record<string, readonly string[]> = {
  "/git-branch-manager/initial": ["caller"],
  "/git-branch-manager/git.import": ["repos"],
  "/git-branch-manager/choose": ["folder"],
  "/git-branch-manager/repo-logos": [],
  "/git-branch-manager/choose-repo-logo": ["path"],
  "/git-branch-manager/reset-repo-logo": ["path"],
  "/git-branch-manager/inspect": ["path"],
  "/git-branch-manager/branches": ["path","base","force"],
  "/git-branch-manager/open-branch": ["path","remote","name"],
  "/git-branch-manager/review-requests": ["path"],
  "/git-branch-manager/open-review-request": ["path","remote","id"],
  "/git-branch-manager/cleanup-toggle": ["path","enabled"],
  "/git-branch-manager/cleanup-refresh": ["path","remote"],
  "/git-branch-manager/cleanup-confirm": ["path","ids","scanId","remote"],
  "/git-branch-manager/cleanup-log": ["id"],
  "/git-branch-manager/cleanup-review": ["paths"],
  "/git-branch-manager/cleanup-scan-v2": ["projects","options"],
  "/git-branch-manager/cleanup-plan-v2": ["projects","options","scope"],
  "/git-branch-manager/cleanup-execute-v2": ["plan","options"],
  "/git-branch-manager/cleanup-report-copy": ["id"],
  "/git-branch-manager/changes": ["path"],
  "/git-branch-manager/change-content": ["path","file","side"],
  "/git-branch-manager/change-action": ["path","file","action","version"],
  "/git-branch-manager/trash-batch": ["path","files","versions"],
  "/git-branch-manager/configure": ["config"],
  "/git-branch-manager/remove": ["path"],
  "/git-branch-manager/toggle": ["path","enabled"],
  "/git-branch-manager/sync": ["path","options"],
  "/git-branch-manager/terminal-query": ["path","kind"],
  "/git-branch-manager/terminal-sync": ["path","options"],
  "/git-branch-manager/terminal-add": ["path","options"],
  "/git-branch-manager/terminal-start": ["path","changes"],
  "/git-branch-manager/terminal-stop": ["path"],
  "/git-branch-manager/git.cleanup.preview": ["folder","id"],
  "/git-branch-manager/git.cleanup.execute": ["token","remotes"],
  "/git-branch-manager/git.cleanup.roots": ["folder"],
  "/git-branch-manager/cleanup-copy": ["id","index"],
  "/git-branch-manager/open-project": ["repo","folder","target"]
}

export function invokeIPC<T>(url: string, options: RequestInit): Promise<T> {
  if (!Object.hasOwn(order, url) || options.method !== 'POST') throw Error('Invalid plugin operation')
  const params: Record<string, unknown> = typeof options.body === 'string' ? JSON.parse(options.body) : {}
  const names = order[url]
  let length = names.length
  while (length && !Object.hasOwn(params, names[length - 1])) length--
  const args = names.slice(0, length).map(name => params[name] ?? null)
  const { desk } = window as Window & { desk?: { invoke(method: string, ...args: unknown[]): Promise<unknown> } }
  if (!desk) throw Error('请从桌面端打开此工具')
  return desk.invoke(url.slice(url.lastIndexOf('/') + 1), ...args) as Promise<T>
}
