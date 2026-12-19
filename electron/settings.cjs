const fs = require('node:fs/promises')
const path = require('node:path')
function migrateSettings(settings) {
  const repos = Array.isArray(settings.repos) ? settings.repos : settings.path && settings.branch ? [{ path: settings.path, branch: settings.branch, minutes: settings.minutes || 15 }] : []
  return { repos, updates: { autoDownload: settings.updates?.autoDownload !== false, autoInstall: settings.updates?.autoInstall === true } }
}
function createSettingsStore(file) {
  let queue = Promise.resolve()
  return {
    save(settings) {
      const snapshot = JSON.stringify(settings, null, 2)
      const write = queue.catch(() => {}).then(async () => {
        await fs.mkdir(path.dirname(file), { recursive: true })
        const temp = file + '.tmp'
        await fs.writeFile(temp, snapshot)
        await fs.rename(temp, file)
      })
      queue = write
      return write
    },
    async load() { return migrateSettings(JSON.parse(await fs.readFile(file, 'utf8'))) }
  }
}
// Called by the host via the serialized v2 worker. Never enable automatic
// work on an imported repository, even if the old installation still runs.
async function importRepositories(config, rows, save) {
  if (!Array.isArray(rows)) throw Error('旧版仓库列表无效')
  const key = value => path.win32.normalize(value).replace(/[\\/]$/, '').toLowerCase()
  const seen = new Set(config.repos.map(repo => key(repo.path)))
  const local = p => typeof p === 'string' && /^[a-z]:[\\/][^\\/]/i.test(p) &&
    !/[:\x00-\x1f]/.test(p.slice(2)) && !p.split(/[\\/]/).some(x => /[. ]$/.test(x))
  const added = []
  for (const row of rows) {
    if (!local(row?.path) || typeof row.branch !== 'string' || /^-|[ ~^:?*[\x00-\x1f\\]|\.\./.test(row.branch) ||
        !Number.isInteger(row.minutes) || row.minutes < 1 || row.minutes > 1440)
      throw Error('仓库信息无效，未导入')
    const id = key(row.path)
    if (seen.has(id)) continue
    seen.add(id)
    const repo = {path:row.path, branch:row.branch, minutes:row.minutes, enabled:false, cleanupEnabled:false}
    if (local(row.logoPath)) repo.logoPath = row.logoPath
    added.push(repo)
  }
  if (added.length) {
    const repos = config.repos.concat(added)
    await save({...config, repos})
    config.repos = repos
  }
  return added.length
}
module.exports = { migrateSettings, createSettingsStore, importRepositories }
