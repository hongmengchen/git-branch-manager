// Shared, conservative multi-repository inventory and cleanup plans.
const fs=require('node:fs/promises'),path=require('node:path')
const {fileURLToPath}=require('node:url')
const {createHash}=require('node:crypto')
const {projectKey}=require('../runtime/terminal.cjs')
const {scanCleanup,removeCandidate,git,statusArgs,worktreeArgs,parseWorktrees,identity,diagnostic,redact}=require('./cleanup.cjs')
const {parseRemote,listRemote}=require('./review-requests.cjs')

const digest=value=>createHash('sha256').update(value).digest('hex')
const lineList=value=>value.split(/\r?\n/).filter(Boolean)
function candidateId(repo,id){return 'git:'+digest(projectKey(repo)+'\0'+id)}
function cleanError(error){const f=error.failure||diagnostic(error);return {code:f.code||'unknown',message:redact(f.output||error.message),hint:redact(f.hint||'请重新审查')}}
async function optional(repo,args){try{return {ok:true,value:await git(repo,args)}}catch(error){return {ok:false,error:cleanError(error)}}}

async function remoteIdentity(repo,name='origin'){
  if(typeof name!=='string'||!name||name.startsWith('-'))return {status:'unknown',reason:'远端名称无效'}
  const result=await optional(repo,['remote','get-url','--all',name])
  if(!result.ok)return {status:'unknown',reason:'无法确认远端地址'}
  const urls=lineList(result.value)
  if(urls.length!==1)return {status:'unknown',reason:'origin 地址不唯一'}
  const raw=urls[0], parsed=parseRemote(raw)
  if(parsed){
    const key=parsed.host.toLowerCase()+'/'+(parsed.provider==='github'?parsed.project.toLowerCase():parsed.project)
    return {status:'known',kind:parsed.provider,identity:digest(key),display:key,parsed}
  }
  try{
    const folder=raw.startsWith('file:')?fileURLToPath(raw):path.resolve(repo,raw)
    if(!raw.startsWith('file:') && /^(?:[a-z][a-z0-9+.-]*:\/\/|[^/\\]+@[^:]+:)/i.test(raw))throw Error('unsupported')
    const real=await fs.realpath(folder)
    return {status:'known',kind:'local',identity:digest(projectKey(real)),display:'本地远端'}
  }catch{return {status:'unknown',reason:'远端身份无法确认'}}
}

async function inspectPullRequests(repo,names,{identify=remoteIdentity,list=listRemote}={}){
  const items=[],checks=[]
  for(const name of names){
    const remote=await identify(repo,name)
    if(remote.kind==='local'){checks.push({remote:name,status:'not_applicable'});continue}
    if(!remote.parsed){checks.push({remote:name,status:'unknown',reason:'远端项目无法识别'});continue}
    const result=await list(remote.parsed)
    if(result.error){checks.push({remote:name,status:'unknown',reason:result.error});continue}
    checks.push({remote:name,status:'known'})
    items.push(...result.items.filter(item=>item.state==='open').map(({id,source,target})=>({remote:name,id,source,target})))
  }
  return {status:checks.some(c=>c.status==='unknown')?'unknown':checks.some(c=>c.status==='known')?'known':'not_applicable',items,checks}
}

async function checkoutStatus(folder){
  try{
    const out=await git(folder,[...statusArgs,'-z'])
    const entries=out.split('\0').filter(Boolean)
    return {status:'known',modified:entries.filter(s=>!s.startsWith('?? ')&&!s.startsWith('!! ')).length,
      untracked:entries.filter(s=>s.startsWith('?? ')).length,ignored:entries.filter(s=>s.startsWith('!! ')).length}
  }catch{return {status:'unknown',reason:'无法确认工作区内容'}}
}

async function inspectHooks(repo){
  const configured=await optional(repo,['config','--local','--get','core.hooksPath'])
  const where=await optional(repo,['rev-parse','--path-format=absolute','--git-path','hooks'])
  if(!where.ok)return {status:'unknown',customPath:configured.ok}
  try{
    const names=(await fs.readdir(where.value.trim())).filter(n=>!n.endsWith('.sample')).sort()
    return {status:'known',customPath:configured.ok,files:names}
  }catch(e){return e.code==='ENOENT'?{status:'known',customPath:configured.ok,files:[]}:{status:'unknown',customPath:configured.ok}}
}

async function inspectProject(folder,{protectedBranch='',protectedByCommon={},prs=false}={}){
  const checkedAt=new Date().toISOString()
  try{
    if(typeof folder!=='string'||!path.isAbsolute(folder))throw Error('必须提供绝对项目路径')
    const root=projectKey((await git(folder,['rev-parse','--show-toplevel'])).trim())
    const common=projectKey((await git(root,['rev-parse','--path-format=absolute','--git-common-dir'])).trim())
    const remote=await remoteIdentity(root)
    const guarded=[...(Array.isArray(protectedBranch)?protectedBranch:[protectedBranch]),...(protectedByCommon[common]||[])]
    const review=await scanCleanup(root,guarded)
    const remoteChecks=[]
    for(const item of review.remotes||[]){const ident=await remoteIdentity(root,item.remote);remoteChecks.push({...item,kind:ident.kind||'unknown'})}
    const pullRequests=prs?await inspectPullRequests(root,(review.remotes||[]).map(r=>r.remote)):{status:'not_requested',items:[]}
    const trees=parseWorktrees(await git(root,worktreeArgs))
    const worktrees=[]
    for(const tree of trees){
      const status=tree.prunable?{status:'unknown',reason:'工作树不可用'}:await checkoutStatus(tree.worktree)
      worktrees.push({path:tree.worktree,oid:tree.HEAD||null,branch:tree.branch?.replace(/^refs\/heads\//,'')||null,
        main:tree===trees[0],locked:!!tree.locked,prunable:!!tree.prunable,activity:'unknown',...status})
    }
    const refs=await git(root,['for-each-ref','--format=%(refname)%00%(objectname)','refs/heads/','refs/remotes/','refs/tags/'])
    const allRefs=lineList(refs).map(line=>{const [ref,oid]=line.split('\0');return {ref,oid}})
    const stash=await optional(root,['stash','list','--format=%H'])
    const keys=await optional(root,['config','--local','--name-only','--list'])
    const config=keys.ok?{status:'known',keys:lineList(keys.value).filter(k=>!/token|secret|password|credential|authorization|api.?key/i.test(k)).sort()}:{status:'unknown',keys:[]}
    const hooks=await inspectHooks(root)
    const unknown=review.unavailable||review.partial||remote.status!=='known'||worktrees.some(w=>w.status==='unknown')||
      !stash.ok||config.status==='unknown'||hooks.status==='unknown'||(prs&&pullRequests.status==='unknown')
    const all=new Map((review.inventory||[]).map(x=>[x.id,x]))
    const classes=new Map([...review.candidates.map(x=>[x.id,{state:x.readOnly?'unknown':'merged',reason:x.recommendation.reasons.join('；')}]),
      ...review.review.map(x=>[x.id,{state:'review',reason:x.reason}]),...review.blocked.map(x=>[x.id,{state:'blocked',reason:x.reason}])])
    // If remote verification failed, local references are still shown but never treated as safe.
    if(!all.size)for(const ref of allRefs.filter(x=>x.ref.startsWith('refs/heads/'))){const name=ref.ref.slice(11);all.set('branch:'+name,{id:'branch:'+name,name,local:{oid:ref.oid,worktree:worktrees.find(w=>w.branch===name)?.path||''},remotes:[]})}
    const comparisons=new Map(),upstreams=new Map()
    async function compare(ref){
      if(!ref||Number.isSafeInteger(ref.ahead)||!review.baseOid)return
      if(!comparisons.has(ref.oid))comparisons.set(ref.oid,optional(root,['rev-list','--left-right','--count',ref.oid+'...'+review.baseOid]))
      await comparisons.get(ref.oid)
    }
    for(const item of all.values()){
      for(const ref of [item.local,...item.remotes])await compare(ref)
      const local=item.local
      if(local?.upstream&&!Number.isSafeInteger(local.upstream.ahead)){
        const key=local.upstream.oid+'..'+local.oid
        if(!upstreams.has(key))upstreams.set(key,optional(root,['rev-list','--count',key]))
        await upstreams.get(key)
      }
    }
    const comparisonValues=new Map(),upstreamValues=new Map()
    for(const [key,value] of comparisons)comparisonValues.set(key,await value)
    for(const [key,value] of upstreams)upstreamValues.set(key,await value)
    function enriched(ref){
      if(!ref)return null
      const value={...ref},result=comparisonValues.get(ref.oid)
      if(!Number.isSafeInteger(value.ahead)&&result?.ok){
        const counts=result.value.trim().split(/\s+/).map(Number)
        if(counts.length===2&&counts.every(Number.isSafeInteger))[value.ahead,value.behind]=counts
      }
      if(ref.upstream){
        value.upstream={...ref.upstream}
        const up=upstreamValues.get(ref.upstream.oid+'..'+ref.oid)
        if(!Number.isSafeInteger(value.upstream.ahead)&&up?.ok&&/^\d+$/.test(up.value.trim()))value.upstream.ahead=Number(up.value.trim())
      }
      value.merge=!Number.isSafeInteger(value.ahead)?'unknown':value.ahead===0?'merged':'unmerged'
      return value
    }
    const branches=[...all.values()].map(item=>{
      const classification=classes.get(item.id)||{state:'unknown',reason:review.error||'无法确认合并状态'}
      const open=pullRequests.items.filter(pr=>pr.source===item.name)
      const occupied=!!item.local?.worktree
      const reasons=[]
      if(classification.state!=='merged')reasons.push(classification.reason)
      if(occupied)reasons.push('分支被工作树占用，活动状态无法可靠确认')
      if(open.length)reasons.push('存在未完成的合并请求')
      if(prs&&pullRequests.status==='unknown')reasons.push('无法确认合并请求状态')
      if(review.partial||review.unavailable)reasons.push('远端状态不完整')
      if(unknown)reasons.push('仓库或工作树状态未能完全核实')
      return {id:candidateId(root,item.id),sourceId:item.id,name:item.name,kind:item.detached?'worktree':'branch',
        state:reasons.length?(classification.state==='unknown'||unknown?'unknown':'blocked'):classification.state,
        reason:classification.reason,blockers:[...new Set(reasons.filter(Boolean))],baseOid:item.base||review.baseOid||null,
        local:enriched(item.local),remotes:(item.remotes||[]).map(enriched),occupied,openPullRequests:open,snapshot:item}
    })
    const {parsed,...publicRemote}=remote
    return {path:root,commonDir:common,checkedAt,identity:publicRemote,defaultBranch:review.defaultBranch||null,baseOid:review.baseOid||null,
      remoteChecks,status:unknown?'unknown':'known',
      error:review.error||null,worktrees,refs:allRefs,stash:stash.ok?{status:'known',count:lineList(stash.value).length}:{status:'unknown'},
      hooks,config,pullRequests,branches}
  }catch(error){return {path:folder,checkedAt,status:'unknown',error:cleanError(error),worktrees:[],refs:[],branches:[]}}
}

async function discover(roots,{maxDepth=3,maxDirectories=10000}={}){
  if(!Array.isArray(roots)||!Number.isSafeInteger(maxDepth)||maxDepth<0||maxDepth>8)throw Error('目录范围或深度无效')
  const found=[],errors=[],skipped=[],seen=new Set(),queue=roots.map(folder=>({folder,depth:0}))
  let visited=0,truncated=false
  while(queue.length){
    const {folder,depth}=queue.shift()
    if(typeof folder!=='string'||!path.isAbsolute(folder)){errors.push({path:String(folder),reason:'必须提供绝对目录'});continue}
    let entries
    try{
      const stat=await fs.lstat(folder)
      if(!stat.isDirectory()||stat.isSymbolicLink()){errors.push({path:folder,reason:'不是普通目录或为符号链接'});continue}
      const key=projectKey(folder);if(seen.has(key))continue;seen.add(key)
      if(++visited>maxDirectories){truncated=true;break}
      entries=await fs.readdir(folder,{withFileTypes:true})
    }catch(error){errors.push({path:folder,reason:redact(error.code||'无法读取目录')});continue}
    if(entries.some(entry=>entry.name==='.git'&&(entry.isDirectory()||entry.isFile())))found.push(projectKey(folder))
    if(depth<maxDepth)for(const entry of entries){
      if(entry.name==='.git')continue
      if(entry.isSymbolicLink()||(entry.isDirectory()&&entry.name==='node_modules')){skipped.push(path.join(folder,entry.name));continue}
      if(entry.isDirectory()){
        if(visited+queue.length>=maxDirectories){truncated=true;break}
        queue.push({folder:path.join(folder,entry.name),depth:depth+1})
      }
    }
  }
  return {roots,found:[...new Set(found)],visited,maxDepth,truncated,errors,skipped,excluded:['.git','node_modules','symbolic links']}
}

function groupCheckouts(projects,keep){
  const keeps=Array.isArray(keep)?keep:keep?[keep]:[]
  const groups=new Map()
  for(const repo of projects){
    if(repo.identity?.status!=='known')continue
    const list=groups.get(repo.identity.identity)||[];list.push(repo);groups.set(repo.identity.identity,list)
  }
  return [...groups.values()].filter(group=>new Set(group.map(r=>r.commonDir)).size>1).map(group=>{
    const chosen=group.filter(r=>keeps.some(p=>projectKey(r.path)===projectKey(p)))
    if(chosen.length>1)throw Error('同一远端只能选择一个保留检出')
    const retained=chosen[0]
    const recommended=retained||group.find(r=>r.status==='known'&&r.worktrees.some(w=>w.main))||null
    return {remote:group[0].identity.display,kind:'independent-clones',paths:group.map(r=>r.path),
      keep:retained?.path||null,recommended:recommended?.path||null,
      reason:retained?'用户指定的保留路径':'建议以此检出作为人工比对基准；未证明其他检出的内容已保留。',
      comparisons:group.map(r=>({path:r.path,checkoutType:r.worktrees.some(w=>w.main&&projectKey(w.path)===projectKey(r.path))?'independent-clone':'linked-worktree',commonDir:r.commonDir,worktreeCount:r.worktrees.length,stash:r.stash,hooks:r.hooks,config:r.config,
        changedRefs:recommended?r.refs.filter(ref=>!recommended.refs.some(x=>x.ref===ref.ref&&x.oid===ref.oid)):r.refs,
        configKeysOnly:recommended?r.config.keys.filter(key=>!recommended.config.keys.includes(key)):[],
        hookNamesOnly:recommended?(r.hooks.files||[]).filter(name=>!(recommended.hooks.files||[]).includes(name)):[],
        comparisonLimit:'配置值和 hook 内容未比较，不能据此认定内容已保留',
        worktrees:r.worktrees})),status:'blocked',blockers:['独立克隆可能包含独有文件、引用、配置或提交；尚未证明已保留，不自动迁移或删除。']}
  })
}

async function scanProjects(projects,{roots=[],depth=3,keep,prs=false,protectedBranches={},protectedByCommon={}}={}){
  if(!Array.isArray(projects)||!Array.isArray(roots)||(!projects.length&&!roots.length))throw Error('必须指定项目或发现目录')
  if(projects.some(p=>typeof p!=='string'||!path.isAbsolute(p))||roots.some(p=>typeof p!=='string'||!path.isAbsolute(p)))throw Error('项目和目录必须是绝对路径')
  const discovery=await discover(roots,{maxDepth:depth})
  const paths=[...new Set([...projects,...discovery.found].map(projectKey))]
  const keeps=Array.isArray(keep)?keep:keep?[keep]:[]
  if(keeps.some(p=>typeof p!=='string'||!path.isAbsolute(p)||!paths.some(x=>projectKey(x)===projectKey(p))))throw Error('保留路径不在本次扫描范围内')
  const results=[]
  for(const folder of paths)results.push(await inspectProject(folder,{protectedBranch:protectedBranches[projectKey(folder)]||'',protectedByCommon,prs}))
  for(const repo of results)for(const branch of repo.branches||[]){
    if(repo.identity?.status!=='known'||branch.kind!=='branch')continue
    const unknown=results.filter(other=>other.path!==repo.path&&other.identity?.status!=='known')
    if(unknown.length){branch.blockers.push('无法确认其他所选项目的远端身份');branch.state='unknown'}
    const occupied=[]
    for(const other of results){
      if(other.path===repo.path||other.identity?.identity!==repo.identity.identity)continue
      for(const tree of other.worktrees||[])if(tree.branch===branch.name)occupied.push({project:other.path,path:tree.path,activity:tree.activity})
    }
    if(occupied.length){
      branch.occupiedElsewhere=occupied
      branch.blockers.push('指定范围内的其他检出正在使用同名分支')
      branch.state='blocked'
    }
  }
  return {schema:'git-branch-manager.scan.v1',readOnly:true,checkedAt:new Date().toISOString(),discovery,
    projects:results,independentClones:groupCheckouts(results,keep)}
}

function planCleanup(scan,scope='local'){
  if(!['local','remote','both'].includes(scope))throw Error('scope 必须是 local、remote 或 both')
  const candidates=[]
  for(const repo of scan.projects||[])for(const branch of repo.branches||[]){
    const steps=[]
    if(branch.local?.worktree&&(scope==='local'||scope==='both'))steps.push({kind:'worktree',path:branch.local.worktree,dependsOn:[]})
    if(branch.local&&!branch.snapshot.detached&&(scope==='local'||scope==='both'))steps.push({kind:'local',ref:'refs/heads/'+branch.name,oid:branch.local.oid,dependsOn:steps.map(x=>x.kind)})
    if(scope==='remote'||scope==='both')for(const remote of branch.remotes)steps.push({kind:'remote',remote:remote.remote,ref:'refs/heads/'+branch.name,oid:remote.oid,dependsOn:steps.map(x=>x.kind)})
    const blockers=[...branch.blockers]
    if(scan.discovery?.truncated||scan.discovery?.errors?.length||scan.discovery?.skipped?.length)blockers.push('发现范围不完整，无法确认其他检出')
    if(!steps.length)blockers.push('所选范围没有引用')
    if(!['known','not_applicable'].includes(repo.pullRequests.status)&&repo.remoteChecks?.some(r=>r.kind!=='local'))blockers.push('删除前需确认未完成的合并请求；请使用 --prs')
    candidates.push({id:branch.id,project:repo.path,sourceId:branch.sourceId,name:branch.name,scope,baseOid:branch.baseOid,
      baseRef:branch.snapshot.baseRef||repo.defaultBranch,referenceOid:branch.local?.oid||branch.remotes[0]?.oid||null,
      worktree:branch.local?.worktree||null,occupiedElsewhere:branch.occupiedElsewhere||[],recommendation:branch.reason,risk:repo.pullRequests.status==='not_requested'?['合并请求状态未检查']:[],
      blockers:[...new Set(blockers)],steps,snapshot:branch.snapshot,prs:repo.pullRequests.status==='known'})
  }
  return {schema:'git-branch-manager.plan.v1',readOnly:true,createdAt:new Date().toISOString(),scope,candidates,
    projects:scan.projects.map(({path,status,error,identity,defaultBranch,baseOid,remoteChecks,pullRequests,worktrees})=>({path,status,error,identity,defaultBranch,baseOid,remoteChecks,pullRequests,worktrees})),
    independentClones:scan.independentClones,discovery:scan.discovery,warnings:scan.warnings||[]}
}

function validateSelection(plan,{ids,scope,remotes=[]}={}){
  if(plan?.schema!=='git-branch-manager.plan.v1'||!['local','remote','both'].includes(scope)||plan.scope!==scope||
    !Array.isArray(ids)||!ids.length||ids.length>500||new Set(ids).size!==ids.length||
    !Array.isArray(remotes)||new Set(remotes).size!==remotes.length||remotes.some(r=>typeof r!=='string'||!r||r.startsWith('-')))
    throw Error('必须明确指定计划、范围及不重复的候选；远程需单独选择')
  if((scope==='remote'||scope==='both')&&!remotes.length)throw Error('远程删除必须通过 --remote 单独指定远端')
  if(scope==='local'&&remotes.length)throw Error('仅本地范围不能选择远端')
  if(!Array.isArray(plan.candidates)||plan.candidates.length>10000)throw Error('计划无效')
  const selected=ids.map(id=>plan.candidates.find(c=>c.id===id))
  if(new Set(plan.candidates.map(c=>c.id)).size!==plan.candidates.length)throw Error('计划包含重复候选')
  if(selected.some((c,i)=>!c||c.id!==candidateId(c.project,c.sourceId)||!path.isAbsolute(c.project)||
    c.snapshot?.id!==c.sourceId||c.scope!==scope))throw Error('候选不属于计划')
  return selected
}

async function executePlan(plan,{ids,scope,remotes=[],protectedBranches={},protectedByCommon={},report,onResult}={}){
  const selected=validateSelection(plan,{ids,scope,remotes})
  if(!Array.isArray(plan.projects)||plan.projects.length>10000)throw Error('计划缺少项目清单')
  if(plan.discovery?.truncated||plan.discovery?.errors?.length||plan.discovery?.skipped?.length)throw Error('原计划的发现范围不完整，请重新扫描。')
  if(plan.discovery?.roots?.length){
    const live=await discover(plan.discovery.roots,{maxDepth:plan.discovery.maxDepth})
    const before=(plan.discovery.found||[]).map(projectKey).sort(),after=live.found.map(projectKey).sort()
    if(live.truncated||live.errors.length||live.skipped.length||JSON.stringify(before)!==JSON.stringify(after))throw Error('发现范围已变化或无法完整确认，请重新扫描。')
  }
  const results=[]
  for(const candidate of selected){
    const steps=[],completed=[]
    const entry={id:candidate.id,project:candidate.project,name:candidate.name,status:'skipped',completed,steps}
    results.push(entry)
    const record=step=>{if(step.ended){steps[steps.length-1]=step;if(step.exit===0&&/^移除工作树 |^删除本地 |^删除已合并的本地 |^删除远端 /.test(step.label))completed.push(step.label)}else steps.push(step);report?.({...step,project:candidate.project,id:candidate.id})}
    try{
      if(candidate.blockers?.length)throw Error('计划中存在阻止原因：'+candidate.blockers.join('；'))
      if(candidate.snapshot?.local?.worktree)throw Error('工作树活动状态未知，保留该候选。')
      const common=projectKey((await git(candidate.project,['rev-parse','--path-format=absolute','--git-common-dir'])).trim())
      const direct=protectedBranches[projectKey(candidate.project)]||[]
      const configured=[...(Array.isArray(direct)?direct:[direct]),...(protectedByCommon[common]||[])]
      const scan=await scanCleanup(candidate.project,configured,{only:candidate.sourceId,report:record})
      const current=scan.candidates.find(c=>c.id===candidate.sourceId)
      if(scan.unavailable||scan.partial||!current||current.readOnly||current.name!==candidate.name||identity(current)!==identity(candidate.snapshot))throw Error('计划后的分支、默认分支或远端状态已变化，请重新审查。')
      if(current.local?.worktree)throw Error('分支已被工作树占用，请重新审查。')
      if((scope==='local'||scope==='both')&&!current.local)throw Error('所选候选没有本地分支。')
      const targets=remotes.filter(name=>current.remotes.some(r=>r.remote===name))
      if(scope!=='local'&&!targets.length)throw Error('此候选没有所选远端引用，或远端状态已变化。')
      const remote=await remoteIdentity(candidate.project)
      const plannedProject=plan.projects.find(p=>projectKey(p.path)===projectKey(candidate.project))
      if(!plannedProject||plannedProject.identity?.status!=='known'||remote.identity!==plannedProject.identity.identity)throw Error('仓库远端身份已变化，请重新审查。')
      for(const other of plan.projects){
        if(projectKey(other.path)===projectKey(candidate.project))continue
        if(other.identity?.status!=='known')throw Error('无法确认其他所选项目的远端身份，请重新扫描。')
        if(other.identity.identity!==remote.identity)continue
        const actual=await remoteIdentity(other.path)
        if(actual.status!=='known'||actual.identity!==remote.identity)throw Error('其他检出的远端身份已变化，无法确认占用状态。')
        const trees=parseWorktrees(await git(other.path,worktreeArgs))
        if(trees.some(w=>w.branch==='refs/heads/'+current.name))throw Error('其他检出正在使用同名分支，已保留。')
      }
      const remoteNames=lineList(await git(candidate.project,['remote']))
      const prs=await inspectPullRequests(candidate.project,remoteNames)
      if(prs.status==='unknown')throw Error('无法确认合并请求状态。')
      if(prs.items.some(pr=>pr.source===current.name))throw Error('分支存在未完成的合并请求。')
      entry.status='running'
      await removeCandidate(candidate.project,configured,current,{report:record,remote:scope==='local'?false:targets,local:scope!=='remote'})
      entry.status='succeeded'
    }catch(error){
      const failure=cleanError(error)
      entry.status=entry.status==='running'?'failed':'skipped'
      entry.error=failure
      entry.completed=[...new Set([...completed,...(error.completed||[])])]
      entry.recovery=entry.completed.length?'部分步骤已完成；核对当前引用和原始 OID 后再决定是否恢复，重新扫描后继续。':'保持现状，核对原因后重新扫描。'
    }
    onResult?.(entry)
  }
  return {schema:'git-branch-manager.execution.v1',scope,finishedAt:new Date().toISOString(),results}
}

module.exports={candidateId,remoteIdentity,inspectPullRequests,checkoutStatus,inspectProject,discover,groupCheckouts,scanProjects,planCleanup,validateSelection,executePlan,cleanError,identity,removeCandidate}
