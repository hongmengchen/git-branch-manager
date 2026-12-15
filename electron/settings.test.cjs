const { test } = require('node:test')
const assert = require('node:assert/strict')
const { migrateSettings, createSettingsStore } = require('./settings.cjs')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')

test('migrates the old single-repository settings without losing the interval', () => {
  const repo = { path: 'C:/work/project', branch: 'main', minutes: 30 }
  assert.deepEqual(migrateSettings(repo), { repos: [repo], updates: { autoDownload: true, autoInstall: false } })
})

test('preserves multiple repositories and handles empty settings', () => {
  const repos = [{ path: 'C:/a', branch: 'main', minutes: 15 }, { path: 'C:/b', branch: 'master', minutes: 5 }]
  assert.deepEqual(migrateSettings({ repos }), { repos, updates: { autoDownload: true, autoInstall: false } })
  assert.deepEqual(migrateSettings({ path: '', branch: '', minutes: 15 }), { repos: [], updates: { autoDownload: true, autoInstall: false } })
})

test('persists independent enabled states and serializes successive saves', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'branch-sync-settings-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const file = path.join(directory, 'settings.json'), store = createSettingsStore(file)
  const settings = { repos: [{ path: 'a', branch: 'main', minutes: 5, enabled: true }, { path: 'b', branch: 'main', minutes: 15, enabled: false }], updates: { autoDownload: false, autoInstall: true } }
  const first = store.save(settings)
  settings.repos[0].enabled = false
  settings.repos[1].enabled = true
  await Promise.all([first, store.save(settings)])
  assert.deepEqual(await createSettingsStore(file).load(), settings)
})
