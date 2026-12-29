const path = require('node:path')
const { projectKey } = require('../runtime/terminal.cjs')
const { execFile } = require('node:child_process')
const { mkdirSync } = require('node:fs')
const { promisify } = require('node:util')
const { createSettingsStore } = require('./settings.cjs')
const { listChanges, readPreview, prepareChange, applyChange, prepareTrashBatch, applyTrashBatch } = require('./changes.cjs')
const { createScheduler } = require('./scheduler.cjs')
const { syncBranch, readUpstreams, defaultUpstream } = require('./sync.cjs')
const { assertNoLegacySync, assertV1Offline, claimSync } = require('./legacy-sync.cjs')
const { listBranches } = require('./branches.cjs')
const { createBranchIndex } = require('./branch-index.cjs')
const { branchUrl } = require('./branch-url.cjs')
const {parseRemote,listRemote,requestUrl}=require('./review-requests.cjs')
const { failureLog, scanCleanup, diagnostic, parseWorktrees, identity } = require('./cleanup.cjs')
const { createTasks } = require('./cleanup-tasks.cjs')
const {scanProjects,planCleanup,validateSelection}=require('./cleanup-plan.cjs')
const {remoteIdentity}=require('./repo-identity.cjs')
const {readLogo,repoLogo}=require('./repo-logo.cjs')
const { randomUUID } = require('node:crypto')

const exec = promisify(execFile)
exports.start = async ({ handle, emit, dir, cache, legacy, syncRunner, generation=1,
  checkV1=assertV1Offline, setTimer=setInterval, clearTimer=clearInterval }) => {
  const jobs = new Map()
  let config, settingsStore, branchIndex
  let settingsWriting = 0
  const state = { history: [], jobs: {} }
  const timers = []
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
    const read = (...args) => git(root, args)
    const branches = (await read('for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads/')).split(/\r?\n/).filter(Boolean)
    if (!branches.length) throw new Error('仓库没有可用的本地分支。')
    const currentBranch = await read('branch', '--show-current')
    const refs = await readUpstreams(read)
    const syncUpstreams = Object.fromEntries(branches.map(branch => [branch, defaultUpstream(refs, branch)]))
    let defaultBranch = ''
    try { defaultBranch = (await read('symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD')).replace(/^origin\//, '') } catch {}
    return { root, branches, currentBranch, remoteBranches: refs.remoteBranches, syncUpstreams, defaultBranch }
  }
  function getRepo(folder) { const repo = config.repos.find(r => r.path === folder); if (!repo) throw new Error('找不到该仓库。'); return repo }
  function getJob(repo) { return scheduler.jobFor(repo) }
  async function sync(repo, current) {
    const job = getJob(repo)
    if (job.busy || job.pending) return
    let release
    job.busy = true; job.syncing = true; notify()
    try {
      let message
      // A v1 CLI can leave its worker running after all Electron windows exit.
      // Check on each run, including an existing timer after v1 starts later.
      if(!syncRunner && process.platform==='win32')await assertNoLegacySync()
      const common=await git(repo.path,['rev-parse','--path-format=absolute','--git-common-dir'])
      if(!path.isAbsolute(common))throw Error('无法核实 Git 公共目录，已暂停同步。')
      release=await claimSync(projectKey(common))
      if(generation===2)await checkV1()
      // Stopping during an asynchronous preflight must not launch a new write.
      if(current && !current())return
      if(syncRunner)message=await syncRunner(repo)
      else message = await syncBranch(repo.path, repo.branch, repo.upstream, repo.allowDirtySync)
      message = require('./cleanup.cjs').redact(message)
      job.syncResult = { message, time: new Date().toISOString() }; log(repo, message)
    } catch (error) { const message = require('./cleanup.cjs').redact(`检查失败：${error.killed ? '连接超时。' : (error.stderr || error.message).trim()}`); job.syncResult = { message, time: new Date().toISOString() }; log(repo, message) }
    finally { release?.(); job.busy = false; job.syncing = false; notify(); branchIndex?.refreshKnown(repo) }
  }
  const scheduler = createScheduler({ jobs, save, sync, log, notify, setTimer, clearTimer })
  let scheduled=false
  if (generation === 2) handle('git.import', async (_, rows) => {
    settingsWriting++
    try {
      const count = await require('./settings.cjs').importRepositories(config, rows, next => settingsStore.save(next))
      if (count) notify()
      return count
    } finally { settingsWriting-- }
  })
  handle('initial', async (_,source) => {
    if(source!=='terminal'&&!scheduled){scheduled=true;startScheduler()}
    return {config,state,platform:process.platform}
  })
  async function addRepo(folder, options={}) {
    const info = await inspect(folder)
    if(options.branch!==undefined && (typeof options.branch!=='string'||!info.branches.includes(options.branch)))throw Error('请选择有效的本地分支。')
    const minutes=options.minutes===undefined?15:Number(options.minutes)
    if(!Number.isInteger(minutes)||minutes<1||minutes>1440)throw Error('检查间隔须为 1–1440 分钟。')
    const existing = config.repos.find(r => process.platform === 'win32' ? r.path.toLowerCase() === info.root.toLowerCase() : r.path === info.root)
    if (existing) {
      if(options.branch!==undefined||options.minutes!==undefined)await configureRepo({path:existing.path,branch:options.branch??existing.branch,minutes:options.minutes??existing.minutes})
      return { ...info, repo: existing, config }
    }
    const repo = { path: info.root, branch: options.branch || [info.currentBranch, info.defaultBranch, 'main', 'master', info.branches[0]].find(b => info.branches.includes(b)), minutes, enabled: false }
    config.repos.push(repo)
    try{await save()}catch(error){config.repos=config.repos.filter(r=>r!==repo);throw error}
    log(repo, '仓库已添加，可以开始同步。')
    branchIndex.refreshKnown(repo)
    return { ...info, repo, config }
  }
  handle('choose', async (native, folder) => {
    if (typeof folder === 'string' && path.isAbsolute(folder)) return addRepo(folder)
    const result = await native('directory', { properties: ['openDirectory'], title: '选择 Git 仓库' })
    if (!result.canceled) return addRepo(result.filePaths[0])
    return null
  })
  handle('repo-logos',async()=>Promise.all(config.repos.map(repoLogo)))
  handle('choose-repo-logo',async(native,folder)=>{
    const repo=getRepo(folder)
    const result=await native('directory',{title:'选择仓库 Logo',defaultPath:repo.path,properties:['openFile'],
      filters:[{name:'图片',extensions:['svg','png','webp','jpg','jpeg','gif','ico']}]})
    if(result.canceled)return false
    const file=result.filePaths?.[0]
    try{await readLogo(file)}catch(error){throw Error(error.code?'无法读取所选 Logo。':error.message)}
    getRepo(folder).logoPath=file
    await save();notify();return true
  })
  handle('reset-repo-logo',async(_,folder)=>{
    delete getRepo(folder).logoPath
    await save();notify()
  })
  handle('terminal-add',(_,folder,options)=>addRepo(path.resolve(folder),options))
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
    const outcome=/^(?:检查失败|同步失败)/.test(job.syncResult.message)?'failed':/^已跳过/.test(job.syncResult.message)?'skipped':'succeeded'
    return {...job.syncResult,outcome}
  })
  handle('terminal-start',async(_,folder,changes={})=>{
    const repo=getRepo(folder),job=getJob(repo)
    if(typeof changes.branch!=='string'||!changes.branch)throw Error('请明确指定要同步的本地分支。')
    if(job.running){
      if(repo.branch!==changes.branch||(changes.minutes!==undefined&&Number(changes.minutes)!==repo.minutes))throw Error('同步正在运行，请先停止后修改分支或间隔。')
      job.keepAlive=true
      return {repo:{...repo},running:true,alreadyRunning:true}
    }
    await configureRepo({path:repo.path,branch:changes.branch,minutes:changes.minutes??repo.minutes??15})
    job.keepAlive=true
    try{await scheduler.toggle(repo)}catch(error){job.keepAlive=false;throw error}
    return {repo:{...repo},running:true,alreadyRunning:false,notice:'已启动定时同步；首次检查结果请通过 status 查看。'}
  })
  handle('terminal-stop',async(_,folder)=>{
    const repo=getRepo(folder),job=getJob(repo)
    if(job.running)await scheduler.toggle(repo)
    else if(repo.enabled){const previous=repo.enabled;repo.enabled=false;try{await save()}catch(error){repo.enabled=previous;throw error}}
    job.keepAlive=false;notify()
    return {repo:{...repo},running:false,notice:'已停止后续定时检查；正在进行的检查不会被终止。'}
  })
  handle('inspect', async (_, folder) => {
    if (typeof folder !== 'string' || !path.isAbsolute(folder)) throw Error('仓库路径无效。')
    return inspect(folder)
  })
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
    if(generation===2){
      // A session association is evidence for review, never proof that a
      // checkout is idle. Keep occupied and protected rows visible without
      // minting an execution token or crossing the irreversible archive gate.
      let item=candidate || result.inventory?.find(c=>c.id===id)
      const checkedOut=trees.find(t=>t.detached?id==='worktree:'+t.worktree:t.branch&&id==='branch:'+t.branch.slice(11))
      // An unavailable origin leaves no inventory. Keep local associations
      // reviewable, but never interpret user input as a Git revision expression.
      if(!item && !checkedOut && result.unavailable && id.startsWith('branch:')){
        const name=id.slice(7)
        const refs=await git(main,['for-each-ref','--format=%(refname)%00%(objectname)','refs/heads/'])
        const match=refs.split(/\r?\n/).find(line=>line.startsWith('refs/heads/'+name+'\0'))
        if(match && !name.includes('\0')){
          item={id,name,local:{oid:match.split('\0')[1],worktree:''},remotes:[]}
        }
      }
      if(!item&&!checkedOut)throw Error(result.error||reason||'未找到对应的分支或工作树，请刷新后重试。')
      const current=item || {id,name:checkedOut.detached?'分离工作树':checkedOut.branch.slice(11),
        detached:!!checkedOut.detached,local:{oid:checkedOut.HEAD,worktree:checkedOut.worktree},remotes:[]}
      const protectedTarget=known.some(r=>r.branch===current.name)
      const basis=current.local?.deletion
      const why=result.error || (result.partial?'远端状态不完整':reason) ||
        (protectedTarget?'受关注的同步目标不可移除':'') || (basis?.status!=='safe' && basis?.reason)
      const block=[why,'关联审查仅供查看，不会归档会话或删除 Git 资源。请在跨仓库清理面板单独复核 Git 资源。'].filter(Boolean).join(' · ')
      return {common,main,trees,known,repo,candidate:{...current,readOnly:true},readOnly:true,block}
    }
    if(result.unavailable || candidate?.readOnly)throw Error(result.error || '远端未全部核实，无法关联清理。')
    if(!candidate)throw Error(reason || '未找到可清理的分支或工作树')
    if(known.some(r=>r.branch===candidate.name || (candidate.local?.worktree && projectKey(r.path)===projectKey(candidate.local.worktree))))throw Error('受关注的工作树或同步目标不可移除')
    return {common,main,trees,known,repo,candidate}
  }
  const plans=new Map()
  handle('git.cleanup.preview',async(_,folder,id)=>{
    const p=await preview(folder,id)
    if(generation===2)return p
    const token=randomUUID()
    if(plans.size>=16)plans.delete(plans.keys().next().value)
    plans.set(token,{...p,expires:Date.now()+600000})
    return {...p,token}
  })
  handle('git.cleanup.execute',async(_,token)=>{
    if(generation===2)throw Error('关联审查仅供查看，不会归档会话或删除 Git 资源。')
    plans.delete(token)
    throw Error('关联会话清理暂不可用；请在跨仓库清理面板重新审查 Git 资源。会话不会自动归档。')
  })
  handle('cleanup-review', async (_, folder) => {
    const info=await inspect(path.resolve(folder))
    const repo=config.repos.find(r=>projectKey(r.path)===projectKey(info.root))
    try { return await scanCleanup(info.root,repo?.branch || info.defaultBranch) }
    catch(e) { throw Error((e.failure || diagnostic(e)).output) }
  })
  async function cleanupProtection(){
    const protectedBranches={},protectedByCommon={},unresolvedManaged=[],managedRepos=[]
    const cache=new Map()
    for(const [index,repo] of config.repos.entries()){
      const key=projectKey(repo.path)
      protectedBranches[key]=[...new Set([...(protectedBranches[key]||[]),repo.branch].filter(Boolean))]
      const identity=await remoteIdentity(repo.path,'origin',{cache})
      managedRepos.push({path:key,branch:repo.branch||'',enabled:repo.enabled===true,identity:identity.status==='known'?identity.identity:null})
      const reasons=[]
      if(identity.status!=='known')reasons.push('identity-unknown')
      try{
        const common=projectKey(await git(repo.path,['rev-parse','--path-format=absolute','--git-common-dir']))
        protectedByCommon[common]=[...new Set([...(protectedByCommon[common]||[]),repo.branch].filter(Boolean))]
      }catch{reasons.push('common-dir-unknown')}
      if(reasons.length)unresolvedManaged.push({index:index+1,reasons})
    }
    return {protectedBranches,protectedByCommon,unresolvedManaged,managedRepos}
  }
  async function batchScan(projects,options={}){
    if(!Array.isArray(projects)||projects.length>128||!Array.isArray(options.roots||[])||(options.roots||[]).length>16||
      typeof (options.prs??false)!=='boolean')throw Error('项目或扫描范围无效')
    const guard=await cleanupProtection()
    return scanProjects(projects,{...options,...guard})
  }
  handle('cleanup-scan-v2',(_,projects,options)=>batchScan(projects,options))
  handle('cleanup-plan-v2',async(_,projects,options,scope)=>planCleanup(await batchScan(projects,options),scope))
  async function executeBatch(native,plan,options={}){
    const selected=validateSelection(plan,options)
    if(selected.some(c=>!Array.isArray(c.blockers)||c.blockers.length))throw Error('包含不可执行或未经完整审查的候选。')
    const guard=await cleanupProtection()
    if(guard.unresolvedManaged.length)throw Error('无法核实已关注仓库是否关联，请修复后重新审查。')
    const selectedCommons=new Set()
    for(const c of selected)selectedCommons.add(projectKey(await git(c.project,['rev-parse','--path-format=absolute','--git-common-dir'])))
    const selectedIdentities=new Set(selected.flatMap(c=>{
      const project=plan.projects.find(p=>projectKey(p.path)===projectKey(c.project))
      return [project?.identity?.identity,...(project?.remoteChecks||[]).filter(r=>options.remotes?.includes(r.remote)).map(r=>r.identity?.identity)].filter(Boolean)
    }))
    const affected=[...new Set(selected.map(c=>c.project))].map(folder=>config.repos.find(r=>projectKey(r.path)===projectKey(folder))||{path:folder,branch:''})
    for(const repo of config.repos){
      try{
        const common=projectKey(await git(repo.path,['rev-parse','--path-format=absolute','--git-common-dir']))
        const project=plan.projects.find(p=>projectKey(p.path)===projectKey(repo.path))
        const managed=guard.managedRepos.find(item=>item.path===projectKey(repo.path))
        const related=selectedIdentities.has(managed?.identity)||selectedIdentities.has(project?.identity?.identity)||(project?.remoteChecks||[]).some(remote=>selectedIdentities.has(remote.identity?.identity))
        if((selectedCommons.has(common)||related)&&!affected.some(item=>projectKey(item.path)===projectKey(repo.path)))affected.push(repo)
      }catch{}
    }
    const blocked=affected.filter(repo=>{const job=getJob(repo);return repo.enabled===true||job.busy||job.pending||job.running})
    const locks=[...new Set(affected.filter(repo=>!blocked.includes(repo)).map(getJob))]
    const busyPaths=blocked.map(repo=>projectKey(repo.path)),busyCommons=[],busyIdentities=[]
    for(const repo of blocked){
      try{busyCommons.push(projectKey(await git(repo.path,['rev-parse','--path-format=absolute','--git-common-dir'])))}catch{}
      const project=plan.projects.find(p=>projectKey(p.path)===projectKey(repo.path))
      const managed=guard.managedRepos.find(item=>item.path===projectKey(repo.path))
      if(managed?.identity)busyIdentities.push(managed.identity)
      if(project?.identity?.identity)busyIdentities.push(project.identity.identity)
      for(const remote of project?.remoteChecks||[])if(remote.identity?.identity)busyIdentities.push(remote.identity.identity)
    }
    for(const job of locks)job.busy=true
    notify()
    let background=false
    const release=()=>{for(const job of locks)job.busy=false;for(const repo of affected)if(!blocked.includes(repo)&&!config.repos.includes(repo))jobs.delete(repo.path);notify()}
    try{
      const detail=selected.map(c=>[c.project,c.name,'基准 '+c.baseOid,...c.steps.filter(s=>s.kind!=='remote'||options.remotes.includes(s.remote)).map(s=>s.kind+' '+(s.ref||s.path||'')+(s.remote?' · '+s.remote:''))].join('\n')).join('\n\n')
      const answer=await native('confirm',{type:'warning',title:'审查跨仓库清理',
        message:'确认执行所选清理计划？执行前会逐项重新核对。',detail:require('./cleanup.cjs').redact(detail),
        buttons:['取消','确认清理'],defaultId:0,cancelId:0,noLink:true})
      if(answer?.response!==1)throw Error('已取消，本次未删除 Git 资源。')
      if(options.remotes?.length){
        const remote=await native('confirm',{type:'warning',title:'确认远端删除',
          message:'确认删除所选远端分支？本地步骤先执行，远端失败时本地步骤不会自动撤销。',
          detail:options.remotes.join('、'),buttons:['取消','确认删除远端'],defaultId:0,cancelId:0,noLink:true})
        if(remote?.response!==1)throw Error('已取消，本次未删除 Git 资源。')
      }
      const started=tasks.startPlan(plan,{ids:options.ids,scope:options.scope,remotes:options.remotes||[],...guard,busyPaths,busyCommons,busyIdentities})
      if(options.background===true){
        background=true
        started.done.catch(()=>{}).finally(release)
        return {taskId:started.id}
      }
      return await started.done
    }finally{if(!background)release()}
  }
  handle('cleanup-execute-v2',executeBatch)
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
    // Legacy single-repository UI enters the same review and execution path.
    const scope=remote?'both':'local'
    const scan=await batchScan([folder],{roots:[],prs:true})
    const plan=planCleanup(scan,scope)
    const chosen=candidates.map(old=>plan.candidates.find(c=>projectKey(c.project)===projectKey(folder)&&c.sourceId===old.id))
    if(chosen.some((c,i)=>!c||identity(c.snapshot)!==identity(candidates[i])||c.blockers.length))throw Error('候选、关联检出或合并请求状态已变化，请使用跨仓库清理重新审查。')
    const remotes=remote?[...new Set(chosen.flatMap(c=>c.steps.filter(s=>s.kind==='remote').map(s=>s.remote)))]:[]
    if(remote&&!remotes.length)throw Error('所选候选没有可确认的远端，请重新审查。')
    try{
      const result=await executeBatch(native,plan,{ids:chosen.map(c=>c.id),scope,remotes,background:true})
      return result.taskId
    }catch(error){if(/^已取消/.test(error.message))return false;throw error}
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
      log(repo, `工作区：${label} · ${file}`)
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
      const count = prepared.filter(item => item.action === 'trash').length
      const detail = [
        names,
        count < files.length && (files.length - count) + ' 个文件将恢复到暂存区版本，未暂存的改动无法撤销。',
        count && count + ' 个未跟踪文件将移入系统回收站。'
      ].filter(Boolean).join('\n\n')
      const result = await native("confirm", { type: 'warning', title: '丢弃所选变更', message: '确认丢弃所选变更？', detail, buttons: ['取消', '丢弃改动'], defaultId: 0, cancelId: 0, noLink: true })
      if (result.response !== 1) return null
      const outcome = await applyTrashBatch(repo.path, prepared, full => native("trash",full))
      log(repo, `工作区：已处理 ${outcome.moved.length} 个文件，失败 ${outcome.failed.length} 个。`)
      return outcome
    } finally { job.busy = false; notify() }
  })
  async function configureRepo(changes) {
    const repo = getRepo(changes.path), job = getJob(repo)
    if (job.running || job.busy || job.pending) throw new Error('请先停止此仓库的同步，等待当前检查结束。')
    const info = await inspect(repo.path)
    if (!info.branches.includes(changes.branch)) throw new Error('请选择有效的本地分支。')
    const minutes = Number(changes.minutes)
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new Error('检查间隔须为 1–1440 分钟。')
    const upstream = changes.upstream ?? (repo.branch === changes.branch ? repo.upstream : '')
    if (upstream && upstream !== repo.upstream && !info.remoteBranches.includes(upstream)) throw new Error('请选择有效的远程分支。')
    const allowDirtySync = changes.allowDirtySync ?? repo.allowDirtySync ?? false
    if (typeof allowDirtySync !== 'boolean') throw Error('无冲突同步设置无效。')
    const previous={branch:repo.branch,minutes:repo.minutes,upstream:repo.upstream,allowDirtySync:repo.allowDirtySync}
    Object.assign(repo, { branch: changes.branch, minutes, upstream, allowDirtySync })
    try{await save()}catch(error){Object.assign(repo,previous);throw error}
    notify(); return { ...repo }
  }
  handle('configure', async (native, changes) => configureRepo(changes))
  handle('remove', async (native, folder) => {
    const repo = getRepo(folder), job = getJob(repo)
    if (job.running || job.busy || job.pending) throw new Error('请先停止此仓库的同步，等待当前检查结束。')
    config.repos = config.repos.filter(r => r !== repo); jobs.delete(folder); await save(); notify(); return config
  })
  handle('toggle', async (native, folder) => {
    const repo=getRepo(folder);await scheduler.toggle(repo)
    if(!getJob(repo).running)getJob(repo).keepAlive=false
  })
  handle('sync', async (native, folder) => { const repo = getRepo(folder); if (getJob(repo).busy || getJob(repo).pending) throw new Error('正在检查，请稍候。'); sync(repo) })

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
      config = { repos: [] }
      if (generation===1 && legacy) {
        try { config = await createSettingsStore(legacy).load() }
        catch (old) { if (old.code !== 'ENOENT') throw old }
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
    timers.push(setTimer(() => { for (const repo of config.repos) branchIndex.refreshKnown(repo) }, 900000))
    timers.push(setTimer(() => {
      for (const repo of config.repos) {
        if (repo.cleanupEnabled && Date.now() - (getJob(repo).cleanup?.scannedAt || 0) >= (repo.minutes || 15) * 60000) refreshCleanup(repo)
      }
    }, 60000))
    for(const timer of timers)timer.unref?.()
    }
    notify()
    const busy = () => tasks.busy() || settingsWriting > 0 || [...jobs.values()].some(job => job.busy || job.pending || (job.running&&job.keepAlive))
    busy.dispose = () => {
      for(const timer of timers.splice(0))clearTimer(timer)
      for(const job of jobs.values())if(job.running){clearTimer(job.timer);job.running=false}
    }
    return busy
}
