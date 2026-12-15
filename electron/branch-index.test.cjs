const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createBranchIndex } = require('./branch-index.cjs')
const { branchUrl } = require('./branch-url.cjs')

test('branch links handle HTTPS, SSH, Unicode and credentials safely', () => {
  assert.equal(branchUrl('https://token:secret@github.com/a/repo.git', 'feature/中文'), 'https://github.com/a/repo/tree/feature%2F%E4%B8%AD%E6%96%87')
  assert.equal(branchUrl('git@gitlab.com:group/sub/repo.git', 'x/y'), 'https://gitlab.com/group/sub/repo/-/tree/x%2Fy')
  assert.equal(branchUrl('ssh://git@github.com/a/b.git', 'main'), 'https://github.com/a/b/tree/main')
  assert.equal(branchUrl('https://github.com.evil.test/a/b', 'main'), null)
  assert.equal(branchUrl('file:///a/b', 'main'), null)
  assert.equal(branchUrl('https://github.com/a/%2e%2e/b', 'main'), null)
})
test('index deduplicates work, isolates bases, persists and retains data on failure', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'branch-index-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  let calls = 0, fail = false
  const list = async (folder, branch, base) => { calls++; if (fail) throw Error('failed'); return { folder, branch, base } }
  const file = path.join(dir, 'index.json'), repo = { path: 'repo', branch: 'main' }
  const index = createBranchIndex({ file, list })
  await Promise.all([index.refresh(repo, ''), index.refresh(repo, '')])
  assert.equal(calls, 1)
  assert.equal(index.snapshot(repo, '').data.folder, 'repo')
  assert.equal(index.snapshot(repo, 'other').data, null)
  assert.equal(index.snapshot({ ...repo, branch: 'other' }, '').data, null)
  const loaded = createBranchIndex({ file, list }); await loaded.load()
  assert.equal(loaded.snapshot(repo, '').data.branch, 'main')
  fail = true; await loaded.refresh(repo, '')
  assert.equal(loaded.snapshot(repo, '').data.branch, 'main')
  assert.match(loaded.snapshot(repo, '').error, /失败/)
})
