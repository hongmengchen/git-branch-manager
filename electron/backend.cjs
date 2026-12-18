const path = require('node:path')
const { projectKey } = require('../runtime/terminal.cjs')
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
const {parseRemote,listRemote,requestUrl}=require('./review-requests.cjs')
const { failureLog, scanCleanup, diagnostic, parseWorktrees, identity } = require('./cleanup.cjs')
const { createTasks } = require('./cleanup-tasks.cjs')
const {scanProjects,planCleanup,validateSelection}=require('./cleanup-plan.cjs')
const { randomUUID } = require('node:crypto')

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
  handle('open-project', async (_, folder, worktree, target) => {
    const repo = getRepo(folder)
    if (typeof worktree !== 'string' || !path.isAbsolute(worktree)) throw Error('工作树目录无效。')
    const trees = parseWorktrees(await git(repo.path, ['worktree', 'list', '--porcelain', '-z']))
    if (!trees.some(tree => projectKey(tree.worktree) === projectKey(worktree))) throw Error('工作树已变更，请刷新后重试。')
    return require('./open-project.cjs').openProject(worktree, target)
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
  async function remoteInfo(repo,name){
    if(typeof name!=='string'||!name||name.startsWith('-'))throw Error('无效的远程名称。')
    const remotes=(await git(repo.path,['remote'])).split(/\r?\n/).filter(Boolean)
    if(!remotes.includes(name))throw Error('远程仓库不存在。')
    return parseRemote(await git(repo.path,['remote','get-url','--',name]))
  }
  handle('review-requests',async (_,folder)=>{
    const repo=getRepo(folder)
    const names=(await git(repo.path,['remote'])).split(/\r?\n/).filter(Boolean)
    return Promise.all(names.map(async name=>{
      try{
        const remote=await remoteInfo(repo,name)
        if(!remote)return {name,error:'不支持此远程地址。',items:[]}
        const result=await listRemote(remote)
        return {name,provider:remote.provider,host:remote.host,project:remote.project,...result}
      }catch{return {name,error:'无法读取此远程地址。',items:[]}}
    }))
  })
  handle('open-review-request',async (native,folder,name,id)=>{
    const remote=await remoteInfo(getRepo(folder),name)
    const url=remote&&requestUrl(remote,id)
    if(!url)throw Error('无效的合并请求。')
    await native('external',url)
  })
  const snapshots=new WeakMap()
  async function refreshCleanup(repo,retry) {
    const job = getJob(repo)
    if (job.busy || job.pending) return
    job.busy = true
    job.cleanup = { ...job.cleanup, scanning: true, error: '' }; notify()
    const saved=snapshots.get(job)||{cache:new Map()}
    snapshots.set(job,saved)
    try {
      const result=await scanCleanup(repo.path,repo.branch,{cache:saved.cache,retry})
      const scannedAt=Date.now()
      if(!result.partial)saved.last={...result,scannedAt}
      job.cleanup={...result,scanId:randomUUID(),scannedAt,scanning:false}
    } catch(error){
      job.cleanup={unavailable:true,partial:true,scanning:false,scannedAt:Date.now(),error:(error.failure || diagnostic(error)).output}
    } finally {
      if(job.cleanup.unavailable && saved.last){
        const {base,scannedAt,candidates,review,blocked}=saved.last
        Object.assign(job.cleanup,{base,staleAt:scannedAt,candidates:candidates.map(c=>({...c,readOnly:true})),review,blocked})
      }
      job.busy=false
      notify()
    }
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
  handle('cleanup-refresh', async (_, folder, retry) => {
    const repo=getRepo(folder)
    if (getJob(repo).busy || getJob(repo).pending) throw Error('仓库正在处理任务，请稍候。')
    if(retry!==undefined && !getJob(repo).cleanup?.remotes?.some(r=>r.remote===retry))throw Error('请刷新远端列表')
    refreshCleanup(repo,retry)
  })
  handle('cleanup-copy', (native,id,index)=>native('copy',failureLog(tasks.get(id),index)))
  handle('cleanup-log', (_, id) => {
    if (!id) return tasks.list()
    const task=tasks.get(id)
    if (!task) throw Error('找不到这条任务记录。')
    return task
  })
  async function roots(folder) {
    if(typeof folder!=='string'||!path.isAbsolute(folder)) throw Error('无效的工作目录')
    const common=projectKey(await git(folder,['rev-parse','--path-format=absolute','--git-common-dir']))
    const trees=parseWorktrees(await git(folder,['worktree','list','--porcelain','-z']))
    const main=trees[0]?.worktree
    if(!main||trees[0].bare||projectKey(await git(main,['rev-parse','--path-format=absolute','--git-common-dir']))!==common)throw Error('无法核对主仓库')
    const known=config.repos.filter(r=>trees.some(t=>projectKey(t.worktree)===projectKey(r.path)))
    return {common,main,trees,known}
  }
  handle('git.cleanup.roots',(_,folder)=>roots(getRepo(folder).path))
  async function preview(folder,id) {
    const {common,main,trees,known}=await roots(folder)
    const repo=known.find(r=>projectKey(r.path)===projectKey(main))||{path:main,branch:''}
    const wt=projectKey(await git(folder,['rev-parse','--show-toplevel']))
    const tree=trees.find(t=>projectKey(t.worktree)===wt)
    if(!id && tree) id=tree.detached?'worktree:'+tree.worktree:'branch:'+tree.branch?.slice(11)
    if(typeof id!=='string'||!id)throw Error('无法核实引用')
    const result=await scanCleanup(main,repo.branch,{only:id})
    const candidate=result.candidates.find(c=>c.id===id)
    const reason=[...result.blocked,...result.review].find(c=>c.id===id)?.reason
    if(result.unavailable || candidate?.readOnly)throw Error(result.error || '远端未全部核实，无法关联清理。')
    if(!candidate)throw Error(reason || '未找到可清理的分支或工作树')
    if(known.some(r=>r.branch===candidate.name || (candidate.local?.worktree && projectKey(r.path)===projectKey(candidate.local.worktree))))throw Error('受关注的工作树或同步目标不可移除')
    return {common,main,trees,known,repo,candidate}
  }
  const plans=new Map()
  handle('git.cleanup.preview',async(_,folder,id)=>{
    const p=await preview(folder,id)
    const token=randomUUID()
    if(plans.size>=16)plans.delete(plans.keys().next().value)
    plans.set(token,{...p,expires:Date.now()+600000})
    return {...p,token}
  })
  handle('git.cleanup.execute',async(native,token,remotes)=>{
    const p=plans.get(token)
    plans.delete(token)
    if(!p || Date.now()>p.expires || !Array.isArray(remotes) || new Set(remotes).size!==remotes.length ||
      remotes.some(name=>!p.candidate.remotes.some(r=>r.remote===name)) || (!p.candidate.local&&!remotes.length))throw Error('范围已变化，请重新审查')
    const {candidate:c,repo}=p
    const locks=[...new Set([repo,...p.known].map(getJob))]
    if(locks.some(job=>job.busy||job.pending))throw Error('正在同步或检查，请稍后重试')
    for(const job of locks)job.busy=true
    notify()
    try {
      const confirm=async(message,items)=>{
        const answer=await native('confirm',{type:'warning',title:'关联清理',message,
          detail:[repo.path,...items].filter(Boolean).join('\n'),buttons:['取消','确认清理'],defaultId:0,cancelId:0,noLink:true})
        if(answer?.response!==1)throw Error('已取消，本次未删除 Git 资源')
      }
      await confirm('确认清理以下 Git 资源？移除目录后不保证可恢复。',[c.name,c.local?.worktree,c.local?.oid,c.local?.upstream?.ahead && `已合入目标分支，领先上游 ${c.local.upstream.ahead} 个提交，删除前将重新核实。`,...remotes.map(r=>r+'/'+c.name)])
      if(remotes.length)await confirm('单独确认删除以下远端分支。本地先执行；远端失败时不会自动撤销本地步骤。',remotes.map(r=>r+'/'+c.name))
      const recheck=async()=>{
        const next=await preview(p.main,c.id)
        if(next.common!==p.common||identity(next.candidate)!==identity(c))throw Error('分支或工作树已变化，请重新审查')
      }
      await recheck()
      // Host verifies all participants and uses the official archive API while sync is locked.
      if(await native('linked-archive',token)!==true)throw Error('会话复核失败')
      const current=await roots(p.main)
      if(current.common!==p.common)throw Error('仓库位置已改变')
      if(c.local?.worktree && !current.trees.some(t=>t.worktree===c.local.worktree)){
        if(require('node:fs').existsSync(c.local.worktree))throw Error('目录仍存在，请手动核对')
        if(c.detached)return {removedByAgent:true}
        c.local.worktree=''
      }
      await recheck()
      if(await native('linked-check',token)!==true)throw Error('关联会话发生变化')
      const result=await tasks.run(repo,[c],remotes)
      if(result.failed)throw Error('Git 清理失败，请查看分支任务日志 · '+result.id)
      return result
    }finally{
      for(const job of locks)job.busy=false
      if(!config.repos.includes(repo))jobs.delete(repo.path)
      notify()
      for(const r of p.known){branchIndex.refreshKnown(r);refreshCleanup(r)}
    }
  })
  handle('cleanup-review', async (_, folder) => {
    const info=await inspect(path.resolve(folder))
    const repo=config.repos.find(r=>projectKey(r.path)===projectKey(info.root))
    try { return await scanCleanup(info.root,repo?.branch || info.defaultBranch) }
    catch(e) { throw Error((e.failure || diagnostic(e)).output) }
  })
  async function cleanupProtection(){
    const protectedBranches={},protectedByCommon={},unresolvedManaged=[]
    for(const repo of config.repos){
      const key=projectKey(repo.path)
      protectedBranches[key]=[repo.branch].filter(Boolean)
      try{
        const common=projectKey(await git(repo.path,['rev-parse','--path-format=absolute','--git-common-dir']))
        protectedByCommon[common]=[...new Set([...(protectedByCommon[common]||[]),repo.branch].filter(Boolean))]
      }catch{unresolvedManaged.push(repo.path)}
    }
    return {protectedBranches,protectedByCommon,unresolvedManaged}
  }
  async function batchScan(projects,options={}){
    if(!Array.isArray(projects)||projects.length>128||!Array.isArray(options.roots||[])||(options.roots||[]).length>16||
      typeof (options.prs??false)!=='boolean')throw Error('项目或扫描范围无效')
    const guard=await cleanupProtection()
    const scan=await scanProjects(projects,{...options,...guard})
    if(guard.unresolvedManaged.length){
      scan.warnings=['无法核实部分已关注仓库的关联：'+guard.unresolvedManaged.join('、')]
      for(const repo of scan.projects)for(const branch of repo.branches||[]){branch.state='unknown';branch.blockers.push('无法确认已关注仓库是否存在关联')}
    }
    return scan
  }
  handle('cleanup-scan-v2',(_,projects,options)=>batchScan(projects,options))
  handle('cleanup-plan-v2',async(_,projects,options,scope)=>planCleanup(await batchScan(projects,options),scope))
  handle('cleanup-execute-v2',async(native,plan,options={})=>{
    const selected=validateSelection(plan,options)
    if(selected.some(c=>!Array.isArray(c.blockers)||c.blockers.length))throw Error('包含不可执行或未经完整审查的候选。')
    const guard=await cleanupProtection()
    if(guard.unresolvedManaged.length)throw Error('无法核实已关注仓库是否关联，请修复后重新审查。')
    const selectedCommons=new Set()
    for(const c of selected)selectedCommons.add(projectKey(await git(c.project,['rev-parse','--path-format=absolute','--git-common-dir'])))
    const affected=[...new Set(selected.map(c=>c.project))].map(folder=>config.repos.find(r=>projectKey(r.path)===projectKey(folder))||{path:folder,branch:''})
    for(const repo of config.repos){
      try{const common=projectKey(await git(repo.path,['rev-parse','--path-format=absolute','--git-common-dir']));if(selectedCommons.has(common)&&!affected.includes(repo))affected.push(repo)}catch{}
    }
    const locks=[...new Set(affected.map(getJob))]
    if(locks.some(job=>job.busy||job.pending||job.running))throw Error('关联仓库正在同步或检查，请先停止并重新审查。')
    for(const job of locks)job.busy=true
    notify()
    let background=false
    const release=()=>{for(const job of locks)job.busy=false;for(const repo of affected)if(!config.repos.includes(repo))jobs.delete(repo.path);notify()}
    try{
      const detail=selected.map(c=>[c.project,c.name,'基准 '+c.baseOid,...c.steps.filter(s=>s.kind!=='remote'||options.remotes.includes(s.remote)).map(s=>s.kind+' '+(s.ref||s.path||'')+(s.remote?' · '+s.remote:''))].join('\n')).join('\n\n')
      const answer=await native('confirm',{type:'warning',title:'审查跨仓库清理',
        message:'确认执行所选清理计划？执行前会逐项重新核对。',detail:require('./cleanup.cjs').redact(detail),
        buttons:['取消','确认清理'],defaultId:0,cancelId:0,noLink:true})
      if(answer?.response!==1)throw Error('已取消，本次未删除 Git 资源。')
      if(options.scope!=='local'){
        const remote=await native('confirm',{type:'warning',title:'确认远端删除',
          message:'确认删除所选远端分支？本地步骤先执行，远端失败时本地步骤不会自动撤销。',
          detail:options.remotes.join('、'),buttons:['取消','确认删除远端'],defaultId:0,cancelId:0,noLink:true})
        if(remote?.response!==1)throw Error('已取消，本次未删除 Git 资源。')
      }
      const started=tasks.startPlan(plan,{ids:options.ids,scope:options.scope,remotes:options.remotes||[],...guard})
      if(options.background===true){
        background=true
        started.done.catch(()=>{}).finally(release)
        return {taskId:started.id}
      }
      return await started.done
    }finally{if(!background)release()}
  })
  handle('cleanup-report-copy',(native,id)=>{
    const task=tasks.get(id)
    if(!task||!task.ended)throw Error('任务尚未完成或记录不存在。')
    return native('copy',require('./cleanup.cjs').redact(JSON.stringify(task,null,2)))
  })
  handle('cleanup-confirm', async (native, folder, ids, scanId, remote=false) => {
    const repo=getRepo(folder), job=getJob(repo)
    const available=job.cleanup?.candidates || []
    if (job.busy || job.pending || typeof remote!=='boolean' || !scanId || scanId!==job.cleanup?.scanId ||
        !Array.isArray(ids) || !ids.length || ids.length>available.length || new Set(ids).size!==ids.length) {
      throw Error('仓库忙或候选已更新，请重新审查。')
    }
    const candidates=ids.map(id=>available.find(item=>item.id===id))
    if (candidates.some(c=>!c || c.readOnly || c.local?.worktree || job.cleanup.unavailable || (!remote && !c.local))) throw Error('清理范围已变化或工作树活动状态未知，请重新审查。')
    job.busy=true
    notify()
    try {
      const detail=candidates.map(c=>[c.name,c.local && !c.detached && '本地分支',c.local?.worktree,c.local?.upstream?.ahead && `已合入目标分支，领先上游 ${c.local.upstream.ahead} 个提交`,
        ...(remote ? c.remotes.map(r=>'远端 '+r.remote+'/'+c.name) : [])].filter(Boolean).join('  ·  ')).join('\n')
      const result=await native('confirm',{ type:'warning',title:'确认清理',
        message:`确认删除 ${ids.length} 项？${remote?'包含所列远端分支。':'不会删除远端分支。'}`,
          detail:folder+'\n\n'+detail+'\n\n执行前会重新检查。删除工作树会移除目录，清理结果不保证可恢复。'+(remote?'本地步骤先执行，远端失败时不会自动撤销本地步骤。':''),
        buttons:['取消','确认删除'],defaultId:0,cancelId:0,noLink:true })
      if (result.response!==1) {job.busy=false;notify();return false}
      tasks.run(repo,candidates,remote).then(result=>{
        log(repo,`清理结束 · 成功 ${result.done} · 失败 ${result.failed}`)
      }).catch(()=>log(repo,'任务中断，请重新扫描并查看日志。')).finally(()=>{
        job.busy=false
        branchIndex.refreshKnown(repo)
        refreshCleanup(repo)
      })
      return tasks.list()[0].id
    } catch(error) {job.busy=false;notify();throw error}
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
    const tasks=await createTasks(cache,(items,warning)=>{
      state.tasks=items
      state.journalWarning=warning
      emit('cleanup-progress',{items,warning})
    })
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
    return () => tasks.busy() || settingsWriting > 0 || [...jobs.values()].some(job => job.busy || job.pending)
}
