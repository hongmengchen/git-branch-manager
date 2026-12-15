const path = require('node:path')
const { execFile } = require('node:child_process')
const { mkdirSync } = require('node:fs')
const { promisify } = require('node:util')
const { createSettingsStore } = require('./settings.cjs')
const { listChanges, readPreview, prepareChange, applyChange, prepareTrashBatch, applyTrashBatch } = require('./changes.cjs')
const { createScheduler } = require('./scheduler.cjs')
const { syncBranch } = require('./sync.cjs')
const { assertNoLegacySync } = require('./legacy-sync.cjs')
const { listBranches } = require('./branches.cjs')
const { createBranchIndex } = require('./branch-index.cjs')
const { branchUrl } = require('./branch-url.cjs')
const { scanCleanup, removeCandidate } = require('./cleanup.cjs')

const exec = promisify(execFile)
const jobs = new Map()
let config, settingsStore, branchIndex
let settingsWriting = 0
const state = { history: [], jobs: {} }

exports.start = async ({ handle, emit, dir, cache, legacy }) => {
  const notify = () => {
    state.jobs = Object.fromEntries([...jobs].map(([key, job]) => [key, {
      running: job.running, busy: job.busy || job.pending, message: job.message,
      cleanup: job.cleanup, syncing: job.syncing, syncResult: job.syncResult
    }]))
    state.repos = config.repos
    emit('state', state)
  }
  const log = (repo, message) => { getJob(repo).message = message; state.history = [{ message, repo: repo.path, time: new Date().toISOString() }, ...state.history].slice(0, 100); notify() }
  async function save() { settingsWriting++; try { return await settingsStore.save(config) } finally { settingsWriting-- } }
  async function git(folder, args) {
    const { stdout } = await exec('git', ['-C', folder, ...args], { timeout: 20000, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' } })
    return stdout.trim()
  }
  async function inspect(folder) {
    const root = await git(folder, ['rev-parse', '--show-toplevel'])
    const branches = (await git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/'])).split(/\r?\n/).filter(Boolean)
    if (!branches.length) throw new Error('仓库没有可用的本地分支。')
    let defaultBranch = ''
    try { defaultBranch = (await git(root, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])).replace(/^origin\//, '') } catch {}
    return { root, branches, defaultBranch }
  }
  function getRepo(folder) { const repo = config.repos.find(r => r.path === folder); if (!repo) throw new Error('找不到该仓库。'); return repo }
  function getJob(repo) { return scheduler.jobFor(repo) }
  async function sync(repo) {
    const job = getJob(repo)
    if (job.busy) return
    job.busy = true; job.syncing = true; notify()
    try {
      let message
      if (process.platform === 'win32') {
        await assertNoLegacySync()
        const base = path.dirname(__dirname)
        const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(base, 'electron', 'run-sync.ps1'), path.join(base, 'sync.ps1'), repo.path, repo.branch], { timeout: 120000, windowsHide: true, maxBuffer: 1024 * 1024 })
        message = stdout.trim() || '检查完成。'
      } else message = await syncBranch(repo.path, repo.branch)
      job.syncResult = { message, time: new Date().toISOString() }; log(repo, message)
    } catch (error) { const message = `检查失败：${error.killed ? '连接超时。' : (error.stderr || error.message).trim()}`; job.syncResult = { message, time: new Date().toISOString() }; log(repo, message) }
    finally { job.busy = false; job.syncing = false; notify(); branchIndex?.refreshKnown(repo) }
  }
  const scheduler = createScheduler({ jobs, save, sync, log, notify })
  let scheduled=false
  handle('initial', async (_,source) => {
    if(source!=='terminal'&&!scheduled){scheduled=true;startScheduler()}
    return {config,state,platform:process.platform}
  })
  async function choose(native){
    const result = await native("directory", { properties: ['openDirectory'], title: '选择 Git 仓库' })
    if (result.canceled) return null
    const info = await inspect(result.filePaths[0])
    const existing = config.repos.find(r => process.platform === 'win32' ? r.path.toLowerCase() === info.root.toLowerCase() : r.path === info.root)
    if (existing) return { repo: existing, branches: info.branches, config }
    const repo = { path: info.root, branch: [info.defaultBranch, 'main', 'master', info.branches[0]].find(b => info.branches.includes(b)), minutes: 15, enabled: false }
    config.repos.push(repo); await save(); log(repo, '仓库已添加，可以开始同步。')
    branchIndex.refreshKnown(repo)
    return { repo, branches: info.branches, config }
  }
  handle('choose',choose)
  handle('terminal-add',(_,folder)=>choose(async()=>({filePaths:[path.resolve(folder)]})))
  handle('terminal-query',async (_,folder,kind)=>{
    const info=await inspect(path.resolve(folder))
    if(kind==='branches')return listBranches(info.root,info.defaultBranch)
    if(kind==='changes')return listChanges(info.root)
    if(kind==='worktrees'){
      const data=await git(info.root,['worktree','list','--porcelain','-z'])
      return data.split('\0\0').filter(Boolean).map(entry=>Object.fromEntries(entry.split('\0').filter(Boolean).map(row=>{
        const [key,...parts]=row.split(' ');return [key,parts.join(' ')||true]
      })))
    }
    throw Error('未知查询')
  })
  handle('terminal-sync',async (_,folder)=>{
    const repo=getRepo(folder),job=getJob(repo)
    if(job.busy||job.pending)throw Error('正在检查，请稍候。')
    await sync(repo)
    if(job.syncResult.message.startsWith('检查失败'))throw Error(job.syncResult.message)
    return job.syncResult
  })
  handle('inspect', async (native, folder) => inspect(getRepo(folder).path))
  handle('branches', async (native, folder, base, force) => {
    const repo = getRepo(folder)
    if (typeof base !== 'string' || base.length > 1024) throw new Error('无效的对比基准。')
    const result = branchIndex.snapshot(repo, base)
    if (force || !result.data) branchIndex.refresh(repo, base)
    return branchIndex.snapshot(repo, base)
  })
  handle('open-branch', async (native, folder, remote, name) => {
    const repo = getRepo(folder)
    if (typeof remote !== 'string' || typeof name !== 'string' || !remote || remote.startsWith('-') || name.length > 1024) throw new Error('无效的远程分支。')
    const remotes = (await git(repo.path, ['remote'])).split(/\r?\n/)
    if (!remotes.includes(remote)) throw new Error('远程仓库不存在。')
    await git(repo.path, ['show-ref', '--verify', '--quiet', `refs/remotes/${remote}/${name}`])
    const url = branchUrl(await git(repo.path, ['remote', 'get-url', '--', remote]), name)
    if (!url) throw new Error('暂不支持此远程仓库的网站链接（支持 GitHub 和 GitLab.com）。')
    await native("external",url)
  })
  async function refreshCleanup(repo) {
    const job = getJob(repo)
    if (!repo.cleanupEnabled || job.busy) return
    job.busy = true
    job.cleanup = { ...job.cleanup, scanning: true, error: '' }; notify()
    try { const result = await scanCleanup(repo.path, repo.branch); job.cleanup = { ...job.cleanup, ...result, scannedAt: Date.now(), scanning: false } }
    catch (error) { job.cleanup = { ...job.cleanup, candidates: [], scannedAt: Date.now(), scanning: false, error: (error.stderr || error.message).trim() } }
    finally { job.busy = false; notify() }
  }
  handle('cleanup-toggle', async (native, folder, enabled) => {
    const repo = getRepo(folder), job = getJob(repo)
    if (typeof enabled !== 'boolean' || job.busy || job.pending) throw new Error('仓库正在处理任务，请稍候。')
    const previous = repo.cleanupEnabled
    job.pending = true; repo.cleanupEnabled = enabled
    try { await save() } catch (error) { repo.cleanupEnabled = previous; throw error } finally { job.pending = false }
    if (enabled) refreshCleanup(repo); else { job.cleanup = null; notify() }
    return { ...repo }
  })
  handle('cleanup-refresh', async (native, folder) => { const repo = getRepo(folder); if (!repo.cleanupEnabled) throw new Error('请先开启清理候选检查。'); await refreshCleanup(repo) })
  handle('cleanup-confirm', async (native, folder, ids) => {
    const repo = getRepo(folder), job = getJob(repo)
    if (!repo.cleanupEnabled || job.busy || job.pending || !Array.isArray(ids) || !ids.length || ids.length > (job.cleanup?.candidates?.length || 0) || new Set(ids).size !== ids.length) throw new Error('选择无效或仓库正在处理任务。')
    const candidates = ids.map(id => job.cleanup?.candidates?.find(item => item.id === id))
    if (candidates.some(item => !item)) throw new Error('候选列表已变化，请刷新后重新选择。')
    job.busy = true; notify()
    try {
      const detail = candidates.map(item => `${item.name}：${[item.local && '本地', ...item.remotes.map(remote => `远程 ${remote.remote}`)].filter(Boolean).join('、')}${item.local?.worktree ? '；删除 worktree：' + item.local.worktree : ''}`).join('\n')
      const result = await native("confirm", { type: 'warning', title: '确认清理分支', message: `确定将以下 ${candidates.length} 项加入删除队列？`, detail: detail + '\n\n远程分支会从服务器删除，worktree 目录会被删除；执行前再次检查，无法保证可恢复。', buttons: ['取消', '确认加入队列'], defaultId: 0, cancelId: 0, noLink: true })
      if (result.response !== 1) { job.busy = false; notify(); return false }
      job.cleanup.queue = candidates.map(item => ({ ...item, status: '等待中' })); notify()
      ;(async () => {
        for (const item of job.cleanup.queue) {
          item.status = '删除中'; notify()
          try { await removeCandidate(repo.path, repo.branch, item); item.status = '已删除'; log(repo, `已清理分支：${item.name}`) }
          catch (error) { item.status = '失败'; item.error = (error.stderr || error.message).trim(); notify() }
        }
        job.busy = false; notify(); branchIndex.refreshKnown(repo); await refreshCleanup(repo)
      })().catch(error => { job.busy = false; job.cleanup.error = error.message; notify() })
      return true
    } catch (error) { job.busy = false; notify(); throw error }
  })
  handle('changes', async (native, folder) => listChanges(getRepo(folder).path))
  handle('change-content', async (native, folder, file, side) => readPreview(getRepo(folder).path, file, side))
  handle('change-action', async (native, folder, file, action) => {
    const repo = getRepo(folder), job = getJob(repo)
    if (job.busy) throw new Error('仓库正在检查，请稍候。')
    job.busy = true; notify()
    try {
      const prepared = await prepareChange(repo.path, file, action)
      const descriptions = {
        trash: ['移入回收站', '未跟踪文件将被移入回收站，可从回收站还原。'],
        discard: ['丢弃未暂存改动', '文件将恢复为暂存区版本。未暂存的内容无法通过软件恢复，已暂存的内容保留。'],
        unstage: ['取消暂存', '文件将从暂存区移除对应改动，工作区内容保留。']
      }
      const [label, detail] = descriptions[action]
      const result = await native("confirm", { type: 'warning', title: label, message: `确定对以下文件执行“${label}”吗？`, detail: `${file}\n\n${detail}`, buttons: ['取消', label], defaultId: 0, cancelId: 0, noLink: true })
      if (result.response !== 1) return false
      await applyChange(repo.path, file, action, prepared.fingerprint, full => native("trash",full))
      log(repo, `${label}：${file}`)
      return true
    } finally { job.busy = false; notify() }
  })
  handle('trash-batch', async (native, folder, files) => {
    const repo = getRepo(folder), job = getJob(repo)
    if (job.busy) throw new Error('仓库正在检查，请稍候。')
    job.busy = true; notify()
    try {
      const prepared = await prepareTrashBatch(repo.path, files)
      const names = files.slice(0, 15).join('\n') + (files.length > 15 ? `\n……另有 ${files.length - 15} 个文件` : '')
      const result = await native("confirm", { type: 'warning', title: '批量移入回收站', message: `确定将 ${files.length} 个文件移入回收站吗？`, detail: `${names}\n\n已跟踪文件会在工作区显示为删除，暂存区不会改变。文件可从回收站还原。`, buttons: ['取消', '移入回收站'], defaultId: 0, cancelId: 0, noLink: true })
      if (result.response !== 1) return null
      const outcome = await applyTrashBatch(repo.path, prepared, full => native("trash",full))
      if (outcome.moved.length) log(repo, `已将 ${outcome.moved.length} 个文件移入回收站。`)
      return outcome
    } finally { job.busy = false; notify() }
  })
  handle('configure', async (native, changes) => {
    const repo = getRepo(changes.path), job = getJob(repo)
    if (job.running || job.busy || job.pending) throw new Error('请先停止此仓库的同步，等待当前检查结束。')
    const info = await inspect(repo.path)
    if (!info.branches.includes(changes.branch)) throw new Error('请选择有效的本地分支。')
    const minutes = Number(changes.minutes)
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new Error('检查间隔须为 1–1440 分钟。')
    Object.assign(repo, { branch: changes.branch, minutes }); await save(); notify(); return { ...repo }
  })
  handle('remove', async (native, folder) => {
    const repo = getRepo(folder), job = getJob(repo)
    if (job.running || job.busy || job.pending) throw new Error('请先停止此仓库的同步，等待当前检查结束。')
    config.repos = config.repos.filter(r => r !== repo); jobs.delete(folder); await save(); notify(); return config
  })
  handle('toggle', async (native, folder) => {
    await scheduler.toggle(getRepo(folder))
  })
  handle('sync', async (native, folder) => { const repo = getRepo(folder); if (getJob(repo).busy) throw new Error('正在检查，请稍候。'); sync(repo) })

    mkdirSync(dir, { recursive: true })
    mkdirSync(cache, { recursive: true })
    settingsStore = createSettingsStore(path.join(dir, 'settings.json'))
    try { config = await settingsStore.load() }
    catch (err) {
      if (err.code !== 'ENOENT') throw err
      try { config = await createSettingsStore(legacy).load() }
      catch (old) {
        if (old.code !== 'ENOENT') throw old
        config = { repos: [] }
      }
      await save()
    }
    branchIndex = createBranchIndex({ file: path.join(cache, 'branch-index.json'), list: listBranches,
      publish: (folder, base, result) => emit('branch-index', { folder, base, result }) })
    await branchIndex.load()
    function startScheduler(){
    scheduler.restore(config.repos)
    for (const repo of config.repos) {
      branchIndex.refreshKnown(repo)
      if (repo.cleanupEnabled) refreshCleanup(repo)
    }
    setInterval(() => { for (const repo of config.repos) branchIndex.refreshKnown(repo) }, 900000).unref()
    setInterval(() => {
      for (const repo of config.repos) {
        if (repo.cleanupEnabled && Date.now() - (getJob(repo).cleanup?.scannedAt || 0) >= (repo.minutes || 15) * 60000) refreshCleanup(repo)
      }
    }, 60000).unref()
    }
    notify()
    return () => settingsWriting > 0 || [...jobs.values()].some(job => job.busy || job.pending)
}
