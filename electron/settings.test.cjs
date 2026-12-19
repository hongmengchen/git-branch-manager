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

test('live v2 import appends unique paths only after durable save and disables automatic work', async () => {
  const { importRepositories } = require('./settings.cjs')
  const current = {path:'C:/a',branch:'mine',minutes:10,enabled:true}
  const config = {repos:[current]}
  const row = {...current,path:'C:/b',cleanupEnabled:true,secret:'skip',logoPath:'C:/icon.png'}
  const rows = [row,{...row,path:'c:/B/'},{...row,path:'c:/A'}]
  await assert.rejects(importRepositories(config, rows, async()=>{throw Error('disk')}), /disk/)
  assert.deepEqual(config.repos,[current])
  await assert.rejects(importRepositories(config,[{...row,path:'C:/../bad'}],assert.fail))
  let saved
  assert.equal(await importRepositories(config, rows, async next=>{saved=next}),1)
  assert.deepEqual(saved.repos,[current,{path:'C:/b',branch:'mine',minutes:10,logoPath:'C:/icon.png',enabled:false,cleanupEnabled:false}])
  assert.equal(await importRepositories(config,rows,assert.fail),0)
})
