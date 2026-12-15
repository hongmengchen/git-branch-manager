const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const exec = promisify(execFile)
async function git(repo, args) {
  return (await exec('git', ['-C', repo, ...args], { windowsHide: true, timeout: 60000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' } })).stdout
}
async function merged(repo, base, oid) {
  try { await git(repo, ['merge-base', '--is-ancestor', oid, base]); return true } catch (e) { if (e.code === 1) return false; throw e }
}
async function scanCleanup(repo, protectedBranch) {
  const remotes = (await git(repo, ['remote'])).trim().split(/\r?\n/).filter(Boolean)
  if (!remotes.includes('origin')) throw new Error('需要 origin 远程仓库才能识别默认分支。')
  const states = []
  for (const remote of remotes) {
    const urls = (await git(repo, ['remote', 'get-url', '--all', remote])).trim().split(/\r?\n/)
    const pushUrls = (await git(repo, ['remote', 'get-url', '--push', '--all', remote])).trim().split(/\r?\n/)
    if (urls.length !== 1 || pushUrls.length !== 1 || urls[0] !== pushUrls[0]) throw new Error(`远程 ${remote} 的读取和推送地址不同，无法安全检查。`)
    const lines = (await git(repo, ['ls-remote', '--symref', remote, 'HEAD', 'refs/heads/*'])).trim().split(/\r?\n/)
    const head = lines.find(line => /^ref: refs\/heads\/.+\tHEAD$/.test(line))
    if (!head) throw new Error(`无法确认远程 ${remote} 的默认分支。`)
    const defaultBranch = head.slice('ref: refs/heads/'.length, -'\tHEAD'.length)
    const refs = lines.map(line => line.match(/^([0-9a-f]{40,64})\trefs\/heads\/(.+)$/)).filter(Boolean).map(m => ({ oid: m[1], name: m[2] }))
    states.push({ remote, defaultBranch, refs })
  }
  const origin = states.find(state => state.remote === 'origin')
  const base = origin.refs.find(ref => ref.name === origin.defaultBranch)
  if (!base) throw new Error('无法读取 origin 默认分支。')
  try { await git(repo, ['cat-file', '-e', `${base.oid}^{commit}`]) } catch { throw new Error('默认分支的最新提交尚未获取，请先同步或运行 git fetch。') }
  const protectedNames = new Set([protectedBranch, ...states.map(s => s.defaultBranch)])
  const raw = await git(repo, ['worktree', 'list', '--porcelain', '-z'])
  const worktrees = raw.split('\0\0').filter(Boolean).map(block => Object.fromEntries(block.split('\0').filter(Boolean).map(line => { const i = line.indexOf(' '); return i < 0 ? [line, true] : [line.slice(0, i), line.slice(i + 1)] })))
  const local = (await git(repo, ['for-each-ref', '--format=%(refname)%00%(objectname)', 'refs/heads/'])).trim().split(/\r?\n/).filter(Boolean)
  const groups = new Map()
  const add = (name, item) => {
    if (!groups.has(name)) groups.set(name, { id: `branch:${name}`, name, base: base.oid, local: null, remotes: [], blocked: false })
    const group = groups.get(name)
    if (item.local) group.local = item.local
    if (item.remote) group.remotes.push(item.remote)
    if (item.blocked) group.blocked = true
  }
  async function comparison(oid) {
    const [ahead, behind] = (await git(repo, ['rev-list', '--left-right', '--count', `${oid}...${base.oid}`])).trim().split(/\s+/).map(Number)
    return { ahead, behind }
  }
  for (const line of local) {
    const [ref, oid] = line.split('\0'), name = ref.slice('refs/heads/'.length)
    if (protectedNames.has(name)) continue
    const wt = worktrees.find(w => w.branch === ref)
    if (wt && (wt === worktrees[0] || wt.locked || wt.prunable)) { add(name, { blocked: true }); continue }
    if (wt && (await git(wt.worktree, ['status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching', '--ignore-submodules=none'])).trim()) { add(name, { blocked: true }); continue }
    if (await merged(repo, base.oid, oid)) add(name, { local: { oid, worktree: wt?.worktree || '', ...await comparison(oid) } })
    else add(name, { blocked: true })
  }
  for (const state of states) for (const ref of state.refs) {
    if (protectedNames.has(ref.name)) continue
    try {
      if (await merged(repo, base.oid, ref.oid)) add(ref.name, { remote: { remote: state.remote, oid: ref.oid, ...await comparison(ref.oid) } })
      else add(ref.name, { blocked: true })
    } catch { add(ref.name, { blocked: true }) }
  }
  return { base: `origin/${origin.defaultBranch}`, candidates: [...groups.values()].filter(group => !group.blocked).map(({ blocked, ...group }) => group) }
}
async function removeCandidate(repo, protectedBranch, candidate) {
  const current = (await scanCleanup(repo, protectedBranch)).candidates.find(item => item.id === candidate.id)
  if (!current || JSON.stringify(current) !== JSON.stringify({ id: candidate.id, name: candidate.name, base: candidate.base, local: candidate.local, remotes: candidate.remotes })) throw new Error('分支、基准或工作区状态已变化，请重新审查。')
  const completed = []
  try {
    for (const remote of current.remotes) {
      const ref = `refs/heads/${current.name}`
      await git(repo, ['push', `--force-with-lease=${ref}:${remote.oid}`, '--', remote.remote, `:${ref}`])
      completed.push(`远程 ${remote.remote}/${current.name}`)
    }
    if (current.local?.worktree) { await git(repo, ['worktree', 'remove', '--', current.local.worktree]); completed.push('worktree') }
    if (current.local) { await git(repo, ['branch', '-d', '--', current.name]); completed.push(`本地 ${current.name}`) }
  } catch (error) {
    if (completed.length) throw new Error(`已删除 ${completed.join('、')}；后续清理失败：${(error.stderr || error.message).trim()}`)
    throw error
  }
}
module.exports = { scanCleanup, removeCandidate }
