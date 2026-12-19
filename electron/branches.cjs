const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const exec = promisify(execFile)
async function git(repo, args) {
  return (await exec('git', ['-C', repo, ...args], { windowsHide: true, timeout: 30000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never', GIT_NO_LAZY_FETCH:'1' } })).stdout
}
// Keep both argv and Git's simultaneous reflog walks bounded. Full selectors
// disambiguate branches sharing a tip; --ignore-missing tolerates deleted refs.
function queueCreationDates(locals, tasks) {
  let batch, bytes = 0
  for (const row of locals) {
    row.createdAt = null
    const size = Buffer.byteLength(row.ref) + 1
    if (!batch || batch.size >= 128 || bytes + size > 12000) {
      batch = new Map()
      tasks.push({ creation: batch })
      bytes = 0
    }
    batch.set(row.ref, row)
    bytes += size
  }
}

async function readCreationDates(repo, batch, run) {
  const log = await run(repo, ['reflog', 'show', '--ignore-missing', '--no-show-signature',
    '--date=iso-strict', '--format=%gD', '--basic-regexp', '--grep-reflog=^branch: Created from ',
    ...batch.keys(), '--'])
  for (const line of log.split(/\r?\n/)) {
    const match = /^(refs\/heads\/.+)@\{([^}]+)\}$/.exec(line)
    if (!match) continue
    const row = batch.get(match[1])
    // Git walks newest first, even when entries from different refs interleave.
    if (row && !row.createdAt && Number.isFinite(Date.parse(match[2]))) row.createdAt = match[2]
  }
}

async function listBranches(repo, configuredBranch, requestedBase = '', run = git) {
  if (typeof requestedBase !== 'string' || requestedBase.length > 1024) throw new Error('无效的对比基准。')
  const [output, remoteOutput, treeOutput] = await Promise.all([
    run(repo, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)%00%(HEAD)', 'refs/heads/', 'refs/remotes/']),
    run(repo, ['remote']),
    run(repo, ['worktree', 'list', '--porcelain', '-z'])
  ])
  const trees = new Map()
  for (const tree of require('./cleanup.cjs').parseWorktrees(treeOutput)) {
    if (tree.branch && !trees.has(tree.branch)) trees.set(tree.branch, tree.worktree)
  }
  const remoteNames = remoteOutput.split(/\r?\n/).filter(Boolean).sort((a, b) => b.length - a.length)
  const rows = output.split(/\r?\n/).filter(Boolean).map(line => {
    const [ref, oid, symref, head] = line.split('\0')
    const local = ref.startsWith('refs/heads/')
    const short = ref.slice(local ? 11 : 13)
    const remote = local ? '' : remoteNames.find(name => short.startsWith(name + '/')) || short.split('/')[0]
    return { ref, oid, symref, name: local ? short : short.slice(remote.length + 1), remote, type: local ? 'local' : 'remote', current: head === '*' }
  }).filter(row => !row.symref && row.name)
  const locals = rows.filter(row => row.type === 'local')
  let defaultBranch = ''
  try { defaultBranch = (await run(repo, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])).trim().replace(/^origin\//, '') } catch {}
  const fallback = [defaultBranch, 'main', 'master', configuredBranch, locals[0]?.name].find(name => locals.some(row => row.name === name)) || ''
  const baseName = requestedBase || fallback
  const base = locals.find(row => row.name === baseName)
  const groups = new Map()
  for (const row of rows) {
    if (!groups.has(row.name)) groups.set(row.name, { name: row.name, local: null, remotes: [] })
    const group = groups.get(row.name)
    if (row.type === 'local') { row.worktree = trees.get(row.ref) || ''; group.local = row }
    else group.remotes.push(row)
  }
  const tasks = []
  // Use immutable tips, never branch names, across both reads. A ref moved
  // during the batch falls back to comparing its original pair of OIDs.
  const counts = new Map()
  if (base && rows.some(row=>row.oid!==base.oid)) {
    try {
      const deltas = await run(repo, ['for-each-ref', '--format=%(objectname)%00%(ahead-behind:'+base.oid+')', 'refs/heads/', 'refs/remotes/'])
      for (const line of deltas.split(/\r?\n/)) {
        const match = /^([a-f0-9]{40,64})\0(\d+) (\d+)$/.exec(line)
        if (!match) continue
        const ahead=Number(match[2]), behind=Number(match[3])
        if (Number.isSafeInteger(ahead) && Number.isSafeInteger(behind)) counts.set(base.oid+'...'+match[1],{ahead,behind})
      }
    } catch (error) {
      if (error.killed || !/ahead-behind/i.test(error.stderr || '')) throw error
    }
  }
  const comparisons = new Map()
  function compare(left,right,target,key) {
    const pair = left+'...'+right
    const reverse = counts.get(right+'...'+left)
    const known = left===right ? {ahead:0,behind:0} : counts.get(pair) || (reverse && {ahead:reverse.behind,behind:reverse.ahead})
    if (known) { target[key]=known; return }
    if (!comparisons.has(pair)) {
      const task={pair,outputs:[]}
      comparisons.set(pair,task)
      tasks.push(task)
    }
    comparisons.get(pair).outputs.push({target,key})
  }
  queueCreationDates(locals, tasks)
  for (const row of rows) {
    if (base) compare(base.oid,row.oid,row,'comparison')
    else row.comparison = { error: '基准分支不存在' }
  }
  for (const group of groups.values()) if (group.local) for (const remote of group.remotes) compare(remote.oid,group.local.oid,remote,'localComparison')
  let index = 0
  async function worker() {
    while (index < tasks.length) {
      const task = tasks[index++]
      try {
        if (task.creation) {
          await readCreationDates(repo, task.creation, run)
          continue
        }
        const result = (await run(repo, ['rev-list', '--left-right', '--count', task.pair])).trim().split(/\s+/).map(Number)
        if (result.length !== 2 || result.some(n => !Number.isSafeInteger(n) || n < 0)) throw new Error('invalid count')
        for (const {target,key} of task.outputs) target[key] = { behind: result[0], ahead: result[1] }
      } catch {
        if (!task.creation) for (const {target,key} of task.outputs) target[key] = { error: '无法比较提交' }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, tasks.length) }, worker))
  const clean = ({ oid, symref, ...row }) => row
  return { base: baseName, baseExists: !!base, baseOptions: locals.map(row => row.name), branches: [...groups.values()].map(group => ({ name: group.name, local: group.local && clean(group.local), remotes: group.remotes.map(clean) })) }
}
module.exports = { listBranches }
