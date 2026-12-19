const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { listBranches } = require('./branches.cjs')

test('one filtered reflog walk separates same-tip aliases, including a concurrent deletion', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'branch-dates-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 4 }))
  const git = (args, date) => execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: path.join(dir, 'empty'), GIT_CONFIG_NOSYSTEM: '1',
      ...(date && { GIT_COMMITTER_DATE: date }) }
  })
  git(['init', '-b', 'main'])
  git(['config', 'user.name', 'Test'])
  git(['config', 'user.email', 'test@example.invalid'])
  git(['commit', '--allow-empty', '-m', 'initial'])
  const first = '2024-01-02T10:30:00+08:00', second = '2024-03-04T11:00:00-07:00'
  git(['branch', 'feature/中文'], first)
  git(['branch', 'second'], second)
  git(['branch', '-m', 'second', 'renamed'])
  git(['branch', 'vanished'])
  git(['-c', 'core.logAllRefUpdates=false', 'branch', 'no-log'])
  let walks = 0
  const result = await listBranches(dir, 'main', '', async (_, args) => {
    if (args[0] === 'reflog') {
      walks++
      git(['branch', '-d', 'vanished'])
    }
    return git(args)
  })
  assert.equal(walks, 1)
  assert.deepEqual(Object.fromEntries(result.branches.map(b => [b.name, b.local.createdAt])), {
    main: null, 'feature/中文': first, renamed: second, vanished: null, 'no-log': null
  })
})

test('large reflog batches bound argv, ignore unrelated selectors and isolate failures', async () => {
  const refs = Array.from({length: 400}, (_, i) => 'refs/heads/' + (i < 200 ? '长'.repeat(60) : 'topic') + i)
  const batches = [], date = '2024-02-03T01:02:03+00:00'
  const result = await listBranches('fixture', 'topic399', '', async (_, args) => {
    if (args[0] === 'for-each-ref') return refs.map(ref => [ref, 'a'.repeat(40), '', ' '].join('\0')).join('\n')
    if (args[0] !== 'reflog') return ''
    const batch = args.filter(arg => arg.startsWith('refs/heads/'))
    batches.push(batch)
    if (batches.length === 1) throw Error('unreadable reflog')
    return [...batch, refs[0]].map(ref => ref + '@{' + date + '}\n' + ref + '@{2020-01-01T00:00:00Z}').join('\n')
  })
  assert.deepEqual(batches.flat(), refs)
  assert.ok(batches.length < 10)
  for (const batch of batches) {
    assert.ok(batch.length <= 128)
    assert.ok(Buffer.byteLength(batch.join(' ')) <= 12000)
  }
  for (const {local} of result.branches) {
    assert.equal(local.createdAt, batches[0].includes(local.ref) ? null : date)
    assert.deepEqual(local.comparison, {ahead: 0, behind: 0})
  }
})

test('groups local and multiple remote branches and compares each against the selected base', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'branch-list-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git('init', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.com')
  git('remote', 'add', 'origin', 'https://example.com/a'); git('remote', 'add', 'other', 'https://example.com/b')
  await fs.writeFile(path.join(dir, 'file'), 'initial'); git('add', 'file'); git('commit', '-m', 'initial')
  const initial = git('rev-parse', 'HEAD')
  git('checkout', '-b', 'feature/中文'); await fs.writeFile(path.join(dir, 'feature'), 'x'); git('add', 'feature'); git('commit', '-m', 'feature')
  const feature = git('rev-parse', 'HEAD')
  git('checkout', 'main'); await fs.writeFile(path.join(dir, 'main'), 'x'); git('add', 'main'); git('commit', '-m', 'main')
  git('update-ref', 'refs/remotes/origin/feature/中文', initial); git('update-ref', 'refs/remotes/other/feature/中文', feature)
  git('update-ref', 'refs/remotes/origin/remote-only', initial)
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
  const data = await listBranches(dir, 'feature/中文')
  assert.equal(data.base, 'main'); assert.equal(data.branches.length, 3)
  const main = data.branches.find(b => b.name === 'main')
  assert.deepEqual(main.local.comparison, { ahead: 0, behind: 0 }); assert.equal(main.local.current, true)
  assert.equal(await fs.realpath(main.local.worktree), await fs.realpath(dir))
  const group = data.branches.find(b => b.name === 'feature/中文')
  assert.equal(group.remotes.length, 2); assert.deepEqual(group.local.comparison, { ahead: 1, behind: 1 })
  assert.ok(Number.isFinite(Date.parse(group.local.createdAt)))
  assert.deepEqual(group.remotes.find(r => r.remote === 'origin').localComparison, { ahead: 1, behind: 0 })
  assert.deepEqual(group.remotes.find(r => r.remote === 'other').localComparison, { ahead: 0, behind: 0 })
  assert.equal(data.branches.find(b => b.name === 'remote-only').local, null)
  git('reflog', 'expire', '--expire=all', 'refs/heads/feature/中文')
  const alternate = await listBranches(dir, 'main', 'feature/中文')
  assert.equal(alternate.branches.find(b => b.name === 'feature/中文').local.createdAt, null)
  assert.equal(alternate.base, 'feature/中文'); assert.deepEqual(alternate.branches.find(b => b.name === 'main').local.comparison, { ahead: 1, behind: 1 })
  const missing = await listBranches(dir, 'main', 'missing')
  assert.equal(missing.baseExists, false); assert.equal(missing.branches[0].local?.comparison.error || missing.branches[0].remotes[0].comparison.error, '基准分支不存在')
})
