const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const exec = promisify(execFile)
function upstreamRemote(remotes, source) {
  return remotes.find(name => source.startsWith(`${name}/`))
}

async function readUpstreams(git) {
  const remotes = (await git('remote')).split(/\r?\n/).filter(Boolean).sort((a, b) => b.length - a.length)
  const refs = await git('for-each-ref', '--format=%(refname:lstrip=2)%00%(symref)', 'refs/remotes/')
  const remoteBranches = refs.split(/\r?\n/).map(row => row.split('\0'))
    .filter(([name, symbolic]) => !symbolic && upstreamRemote(remotes, name)).map(([name]) => name)
  return { remotes, remoteBranches }
}

function defaultUpstream({ remotes, remoteBranches }, branch) {
  const origin = `origin/${branch}`
  if (remoteBranches.includes(origin)) return origin
  const match = remoteBranches.find(source => source.slice(upstreamRemote(remotes, source).length + 1) === branch)
  if (match) return match
  if (remotes.includes('origin')) return origin
  return remotes.length === 1 ? `${remotes[0]}/${branch}` : ''
}

async function syncBranch(folder, branch, selectedUpstream = '', allowDirtySync = false) {
  async function git(...args) {
    const result = await exec('git', ['-C', folder, ...args], { timeout: 120000, windowsHide: true, maxBuffer: 1024 * 1024, env: { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -oBatchMode=yes' } })
    return result.stdout.trim()
  }
  try {
    const localRef = `refs/heads/${branch}`
    await git('check-ref-format', localRef)
    const current = await git('branch', '--show-current')
    if (allowDirtySync !== true && await git('status', '--porcelain', '--untracked-files=normal')) return '已跳过：工作区有未提交或未跟踪的文件。'
    const refs = await readUpstreams(git)
    const upstream = selectedUpstream || defaultUpstream(refs, branch)
    if (!upstream) return '已跳过：没有可用的同名上游，请选择远程分支。'
    const remote = upstreamRemote(refs.remotes, upstream)
    if (!remote) return `已跳过：${upstream} 的远程仓库不存在。`
    const remoteRef = `refs/heads/${upstream.slice(remote.length + 1)}`
    await git('check-ref-format', remoteRef)
    const trackingRef = `refs/remotes/${upstream}`
    const fetch = ['fetch', '--no-tags', '--no-recurse-submodules', '--no-prune', '--no-prune-tags', '--refmap=', '--', remote]
    await git(...fetch, `${remoteRef}:${trackingRef}`)
    const remoteOid = await git('rev-parse', '--verify', `${trackingRef}^{commit}`)
    const counts = (await git('rev-list', '--left-right', '--count', `${localRef}...${remoteOid}`)).split(/\s+/)
    if (counts.length !== 2 || counts.some(n => !/^\d+$/.test(n))) throw new Error('无法读取分支的领先和落后状态。')
    const [ahead, behind] = counts.map(Number)
    if (ahead > 0) return `已跳过：本地领先 ${ahead} 个提交，落后 ${behind} 个提交。`
    if (behind === 0) return `已是最新：${branch} 与 ${upstream} 一致。`
    if (allowDirtySync !== true && await git('status', '--porcelain', '--untracked-files=normal')) return '已跳过：检查期间工作区发生了变化。'
    if (current === branch) {
      if (await git('branch', '--show-current') !== branch) return '已跳过：检查期间当前分支发生了变化。'
      try {
        await git('merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', remoteOid)
      } catch (error) {
        if (/would be (overwritten|removed) by merge|unmerged files/.test(error.stderr))
          return '已跳过：本地变更与远端更新冲突，未自动合并。'
        throw error
      }
    } else await git(...fetch, `${remoteRef}:${localRef}`)
    return `同步成功：${branch} 从 ${upstream} 更新（之前落后 ${behind} 个提交）。`
  } catch (error) { return `同步失败：${(error.stderr || error.message).trim()}` }
}
module.exports = { syncBranch, readUpstreams, defaultUpstream }
