const fs = require('node:fs/promises')
const { createReadStream } = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const exec = promisify(execFile)
const limit = 1024 * 1024
const previewLimit = 20 * 1024 * 1024
async function git(repo, args) {
  return (await exec('git', ['-C', repo, ...args], { windowsHide: true, timeout: 20000, maxBuffer: 4 * limit, encoding: 'buffer', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' } })).stdout
}
async function listChanges(repo) {
  const parts = (await git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])).toString('utf8').split('\0')
  const files = []
  for (let i = 0; i < parts.length && parts[i]; i++) {
    const entry = parts[i], status = entry.slice(0, 2), name = entry.slice(3)
    const original = /[RC]/.test(status) ? parts[++i] : name
    files.push({ path: name, original, status })
  }
  return files
}
function text(data) {
  if (data.length > limit) throw new Error('文件超过 1 MB，无法预览。')
  if (data.includes(0)) throw new Error('二进制文件无法预览。')
  return new TextDecoder('utf-8', { fatal: true }).decode(data)
}
async function show(repo, spec) {
  try { return text(await git(repo, ['show', spec])) }
  catch (error) { if (error.code === 128) return ''; throw error }
}
async function readChanges(repo, file, side) {
  const item = (await listChanges(repo)).find(entry => entry.path === file)
  if (!item) throw new Error('文件状态已变化，请刷新列表。')
  if (side !== 'staged' && side !== 'working') throw new Error('无效的查看类型。')
  const index = item.status === '??' ? '' : await show(repo, `:${file}`)
  if (side === 'staged') return { original: await show(repo, `HEAD:${item.original}`), modified: index }
  let modified = ''
  try {
    const root = await fs.realpath(repo), full = await fs.realpath(path.resolve(root, file))
    const relative = path.relative(root, full)
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('无法预览仓库外的文件。')
    const stat = await fs.stat(full)
    if (!stat.isFile() || stat.size > limit) throw new Error('文件不是普通文本或超过 1 MB，无法预览。')
    modified = text(await fs.readFile(full))
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  return { original: index, modified }
}
async function readPreview(repo, file, side) {
  const item = (await listChanges(repo)).find(entry => entry.path === file)
  if (!item) throw new Error('文件状态已变化，请刷新列表。')
  if (!['staged', 'working'].includes(side)) throw new Error('无效的查看类型。')
  const types = { '.html': 'html', '.htm': 'html', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml', '.pdf': 'application/pdf' }
  const type = types[path.extname(file).toLowerCase()]
  if (!type) return { kind: 'text', ...await readChanges(repo, file, side) }
  let data
  if (side === 'staged') {
    if (item.status[0] === 'D' || item.status === '??') return { kind: type, missing: true }
    const size = Number((await git(repo, ['cat-file', '-s', `:${file}`])).toString())
    if (!Number.isSafeInteger(size) || size > previewLimit) throw new Error('文件超过 20 MB，无法预览。')
    data = (await exec('git', ['-C', repo, 'show', `:${file}`], { windowsHide: true, timeout: 20000, maxBuffer: previewLimit + 1024, encoding: 'buffer', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' } })).stdout
  } else {
    try {
      const root = await fs.realpath(repo), full = await fs.realpath(path.resolve(root, file))
      const relative = path.relative(root, full)
      if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('无法预览仓库外的文件。')
      const stat = await fs.stat(full)
      if (!stat.isFile() || stat.size > previewLimit) throw new Error('文件不是普通文件或超过 20 MB，无法预览。')
      data = await fs.readFile(full)
      if (data.length > previewLimit) throw new Error('文件超过 20 MB，无法预览。')
    } catch (error) { if (error.code === 'ENOENT') return { kind: type, missing: true }; throw error }
  }
  if (type === 'html') {
    const html = new TextDecoder('utf-8', { fatal: true }).decode(data)
    let diff
    try { diff = await readChanges(repo, file, side) } catch { diff = null }
    return { kind: type, html, diff }
  }
  return { kind: type === 'application/pdf' ? 'pdf' : 'image', mime: type, base64: data.toString('base64') }
}
async function prepareChange(repo, file, action) {
  if (typeof file !== 'string' || !file || path.isAbsolute(file) || file.split(/[\\/]/).some(part => part === '..' || part === '.')) throw new Error('无效的文件路径。')
  const item = (await listChanges(repo)).find(entry => entry.path === file &&
    (action === 'unstage' ? entry.status !== '??' : entry.status[1] !== ' '))
  if (!item) throw new Error('文件状态已变化，请刷新列表。')
  if (/[RCU]/.test(item.status) || ['AA', 'DD'].includes(item.status)) throw new Error('重命名或冲突文件暂不支持此操作，请使用 Git 处理。')
  if (action === 'trash-batch') action = item.status === '??' ? 'trash' : 'discard'
  const valid = action === 'trash' ? item.status === '??'
    : action === 'discard' ? /^[ MAT][MD]$/.test(item.status)
    : action === 'unstage' && item.status[0] !== ' '
  if (!valid) throw new Error('文件状态已变化，请刷新列表。')
  const root = await fs.realpath(repo), full = path.resolve(root, file)
  let parentPath = path.dirname(full), parent
  while (!parent) {
    try { parent = await fs.realpath(parentPath) } catch (error) {
      if (error.code !== 'ENOENT' || parentPath === root || path.dirname(parentPath) === parentPath) throw error
      parentPath = path.dirname(parentPath)
    }
  }
  const relative = path.relative(root, parent)
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('无法操作仓库外的文件。')
  const index = await git(repo, ['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', file])
  if (index.toString().startsWith('160000 ')) throw new Error('暂不支持操作子模块。')
  const head = await git(repo, ['rev-parse', '--verify', 'HEAD']).catch(() => Buffer.from('unborn'))
  const hash = createHash('sha256').update(item.status).update(index).update(head)
  try {
    const stat = await fs.lstat(full)
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('只支持操作普通文件，暂不支持目录或链接。')
    hash.update(String(stat.size)).update(String(stat.mtimeMs))
    for await (const chunk of createReadStream(full)) hash.update(chunk)
  } catch (error) { if (error.code !== 'ENOENT' || action === 'trash') throw error; hash.update('missing') }
  return { full, action, fingerprint: hash.digest('hex') }
}
async function applyChange(repo, file, action, expected, trash) {
  const current = await prepareChange(repo, file, action)
  if (current.fingerprint !== expected) throw new Error('文件或仓库状态已变化，请刷新并重新确认。')
  if (current.action === 'trash') await trash(current.full)
  else await git(repo, ['--literal-pathspecs', 'restore', action === 'unstage' ? '--staged' : '--worktree', '--', file])
}
async function prepareTrashBatch(repo, files) {
  if (!Array.isArray(files) || !files.length || files.some(file => typeof file !== 'string') || new Set(files).size !== files.length) throw new Error('请选择不同的文件。')
  const prepared = []
  for (const file of files) {
    try { prepared.push({ file, ...(await prepareChange(repo, file, 'trash-batch')) }) }
    catch (error) { throw new Error(`${file}：${error.message}`) }
  }
  return prepared
}
async function applyTrashBatch(repo, prepared, trash) {
  const moved = [], failed = []
  for (const item of prepared) {
    try { await applyChange(repo, item.file, item.action, item.fingerprint, trash); moved.push(item.file) }
    catch (error) { failed.push({ file: item.file, message: error.message }) }
  }
  return { moved, failed }
}
module.exports = { listChanges, readChanges, readPreview, prepareChange, applyChange, prepareTrashBatch, applyTrashBatch }
