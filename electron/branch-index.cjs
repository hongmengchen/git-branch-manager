const fs = require('node:fs/promises')

function createBranchIndex({ file, list, publish = () => {} }) {
  const entries = new Map(), pending = new Map()
  let writing = Promise.resolve()
  const key = (repo, base) => JSON.stringify([repo.path, repo.branch, base || ''])
  async function load() {
    try {
      const saved = JSON.parse(await fs.readFile(file, 'utf8'))
      if (Array.isArray(saved)) for (const item of saved) if (typeof item.key === 'string' && item.data && typeof item.updatedAt === 'number') entries.set(item.key, item)
    } catch {}
  }
  function snapshot(repo, base) { const item = entries.get(key(repo, base)); return { data: item?.data || null, updatedAt: item?.updatedAt || null, refreshing: pending.has(key(repo, base)), error: item?.error || '' } }
  function refresh(repo, base = '') {
    const id = key(repo, base)
    if (pending.has(id)) return pending.get(id)
    const promise = Promise.resolve().then(() => list(repo.path, repo.branch, base)).then(data => {
      entries.set(id, { key: id, data, updatedAt: Date.now() })
      writing = writing.catch(() => {}).then(async () => { await fs.writeFile(file + '.tmp', JSON.stringify([...entries.values()].map(({ error, ...item }) => item))); await fs.rename(file + '.tmp', file) })
      return writing
    }).catch(() => { const old = entries.get(id); entries.set(id, { key: id, data: old?.data || null, updatedAt: old?.updatedAt || null, error: '索引更新失败，请检查仓库是否可用。' }) }).finally(() => { pending.delete(id); publish(repo.path, base, snapshot(repo, base)) })
    pending.set(id, promise)
    return promise
  }
  return { load, snapshot, refresh, refreshKnown(repo) { const bases = new Set(['']); for (const id of entries.keys()) { try { const [folder, branch, base] = JSON.parse(id); if (folder === repo.path && branch === repo.branch) bases.add(base) } catch {} } for (const base of bases) refresh(repo, base) } }
}
module.exports = { createBranchIndex }
