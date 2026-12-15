const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const exec = promisify(execFile)
async function syncBranch(folder, branch) {
  async function git(...args) {
    const result = await exec('git', ['-C', folder, ...args], { timeout: 120000, windowsHide: true, maxBuffer: 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -oBatchMode=yes' } })
    return result.stdout.trim()
  }
  try {
    const localRef = `refs/heads/${branch}`
    await git('check-ref-format', localRef)
    const current = await git('symbolic-ref', '--quiet', '--short', 'HEAD')
    if (await git('status', '--porcelain', '--untracked-files=normal')) return '已跳过：工作区有未提交或未跟踪的文件。'
    const upstream = await git('for-each-ref', '--format=%(upstream)', localRef)
    if (!upstream) return '已跳过：目标分支没有配置远程上游。'
    const remote = await git('config', '--get', `branch.${branch}.remote`)
    const remoteRef = await git('config', '--get', `branch.${branch}.merge`)
    if (!remote || remote === '.' || !remoteRef.startsWith('refs/heads/')) return '已跳过：目标分支没有可用的远程上游。'
    await git('fetch', '--no-tags', remote)
    const counts = (await git('rev-list', '--left-right', '--count', `${localRef}...${upstream}`)).split(/\s+/)
    if (counts.length !== 2 || counts.some(n => !/^\d+$/.test(n))) throw new Error('无法读取分支的领先和落后状态。')
    const [ahead, behind] = counts.map(Number)
    if (ahead > 0) return `已跳过：本地领先 ${ahead} 个提交，落后 ${behind} 个提交。`
    if (behind === 0) return `已是最新：${branch} 与 ${upstream} 一致。`
    if (await git('status', '--porcelain', '--untracked-files=normal')) return '已跳过：检查期间工作区发生了变化。'
    if (current === branch) {
      if (await git('symbolic-ref', '--quiet', '--short', 'HEAD') !== branch) return '已跳过：检查期间当前分支发生了变化。'
      await git('-c', 'pull.rebase=false', 'pull', '--ff-only', '--no-autostash')
    } else await git('fetch', '--no-tags', remote, `${remoteRef}:${localRef}`)
    return `同步成功：${branch} 从 ${upstream} 更新（之前落后 ${behind} 个提交）。`
  } catch (error) { return `同步失败：${(error.stderr || error.message).trim()}` }
}
module.exports = { syncBranch }
