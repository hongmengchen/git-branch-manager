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
module.exports = { migrateSettings, createSettingsStore }
