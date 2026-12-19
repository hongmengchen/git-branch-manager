// Shared, conservative multi-repository inventory and cleanup plans.
const fs=require('node:fs/promises'),path=require('node:path')
const {createHash}=require('node:crypto')
const {projectKey}=require('../runtime/terminal.cjs')
const {scanCleanup,removeCandidate,git,worktreeArgs,parseWorktrees,identity,diagnostic,redact}=require('./cleanup.cjs')
const {listRemote}=require('./review-requests.cjs')
const {remoteIdentity}=require('./repo-identity.cjs')
const {checkoutStatus,treeEvidence}=require('./worktree-evidence.cjs')

const digest=value=>createHash('sha256').update(value).digest('hex')
const lineList=value=>value.split(/\r?\n/).filter(Boolean)
function candidateId(repo,id){return 'git:'+digest(projectKey(repo)+'\0'+id)}
function managedFingerprint(repos){return digest(JSON.stringify(repos.map(repo=>({path:projectKey(repo.path),branch:repo.branch||'',enabled:repo.enabled===true,identity:repo.identity||null})).sort((a,b)=>a.path.localeCompare(b.path)||a.branch.localeCompare(b.branch))))}
function cleanError(error){const f=error.failure||diagnostic(error);return {code:f.code||'unknown',message:redact(f.output||error.message),hint:redact(f.hint||'请重新审查')}}
async function optional(repo,args){try{return {ok:true,value:await git(repo,args)}}catch(error){return {ok:false,error:cleanError(error)}}}

async function inspectPullRequests(repo,names,{identify=remoteIdentity,list=listRemote}={}){
  const items=[],observed=[],checks=[]
  for(const name of names){
    const remote=await identify(repo,name)
    if(remote.kind==='local'){checks.push({remote:name,status:'not_applicable'});continue}
    if(!remote.parsed){checks.push({remote:name,status:'unknown',reason:'远端项目无法识别'});continue}
    const result=await list(remote.parsed)
    if(result.error){checks.push({remote:name,status:'unknown',reason:result.error});continue}
    checks.push({remote:name,status:'known'})
    const records=result.items.map(({id,source,target,state,updatedAt,sourceOid,mergeCommit})=>({remote:name,id,source,target,state,updatedAt:updatedAt||'',sourceOid:sourceOid||'',mergeCommit:mergeCommit||''}))
    observed.push(...records)
    items.push(...records.filter(item=>item.state==='open').map(({remote,id,source,target})=>({remote,id,source,target})))
  }
  observed.sort((a,b)=>a.remote.localeCompare(b.remote)||a.id-b.id)
  return {status:checks.some(c=>c.status==='unknown')?'unknown':checks.some(c=>c.status==='known')?'known':'not_applicable',items,observed,checks}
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

async function inspectProject(folder,{protectedBranch='',protectedByCommon={},prs=false,identify=remoteIdentity,identityOptions={},listPullRequests=listRemote,sessionLookup}={}){
  const checkedAt=new Date().toISOString()
  try{
    if(typeof folder!=='string'||!path.isAbsolute(folder))throw Error('必须提供绝对项目路径')
    const root=projectKey((await git(folder,['rev-parse','--show-toplevel'])).trim())
    const common=projectKey((await git(root,['rev-parse','--path-format=absolute','--git-common-dir'])).trim())
    const resolveIdentity=(repo,name)=>identify(repo,name,identityOptions)
    const remote=await resolveIdentity(root)
    const guarded=[...(Array.isArray(protectedBranch)?protectedBranch:[protectedBranch]),...(protectedByCommon[common]||[])]
    const inventoryCounts=new Map()
    const review=await scanCleanup(root,guarded,{inventoryCounts})
    const remoteChecks=[]
    for(const item of review.remotes||[]){
      const {parsed,...ident}=await resolveIdentity(root,item.remote)
      remoteChecks.push({...item,kind:ident.kind||'unknown',identity:ident})
    }
    const pullRequests=prs?await inspectPullRequests(root,(review.remotes||[]).map(r=>r.remote),{identify:resolveIdentity,list:listPullRequests}):{status:'not_requested',items:[],observed:[]}
    const trees=parseWorktrees(await git(root,worktreeArgs))
    const worktrees=[]
    for(const tree of trees)worktrees.push({...await treeEvidence(tree,review.baseOid,{sessionLookup}),main:tree===trees[0]})
    const refs=await git(root,['for-each-ref','--format=%(refname)%00%(objectname)','refs/heads/','refs/remotes/','refs/tags/'])
    const allRefs=lineList(refs).map(line=>{const [ref,oid]=line.split('\0');return {ref,oid}})
    const stash=await optional(root,['stash','list','--format=%H'])
    const keys=await optional(root,['config','--local','--name-only','--list'])
    const config=keys.ok?{status:'known',keys:lineList(keys.value).filter(k=>!/token|secret|password|credential|authorization|api.?key/i.test(k)).sort()}:{status:'unknown',keys:[]}
    const hooks=await inspectHooks(root)
    const unknown=review.unavailable||review.partial||remote.status!=='known'||remoteChecks.some(r=>r.identity.status!=='known')||review.localDefault?.status==='unknown'||worktrees.some(w=>w.status==='unknown'||w.truncated)||
      !stash.ok||config.status==='unknown'||hooks.status==='unknown'||(prs&&pullRequests.status==='unknown')
    const all=new Map((review.inventory||[]).map(x=>[x.id,x]))
    const classes=new Map([...review.candidates.map(x=>[x.id,{state:x.readOnly?'unknown':'merged',reason:x.recommendation.reasons.join('；')}]),
      ...review.review.map(x=>[x.id,{state:'review',reason:x.reason}]),...review.blocked.map(x=>[x.id,{state:'blocked',reason:x.reason}])])
    // If remote verification failed, local references are still shown but never treated as safe.
    if(!all.size)for(const ref of allRefs.filter(x=>x.ref.startsWith('refs/heads/'))){const name=ref.ref.slice(11);all.set('branch:'+name,{id:'branch:'+name,name,local:{oid:ref.oid,worktree:worktrees.find(w=>w.branch===name)?.path||''},remotes:[]})}
    const upstreamValues=await completeCounts(all.values(),review.baseOid,inventoryCounts,args=>optional(root,args))
    function enriched(ref){
      if(!ref)return null
      const value={...ref}
      if(!Number.isSafeInteger(value.ahead))Object.assign(value,inventoryCounts.get(ref.oid))
      if(ref.upstream){
        value.upstream={...ref.upstream}
        const up=ref.upstream.oid&&upstreamValues.get(ref.upstream.oid+'..'+ref.oid)
        if(!Number.isSafeInteger(value.upstream.ahead)&&Number.isSafeInteger(up))value.upstream.ahead=up
      }
      value.merge=!Number.isSafeInteger(value.ahead)?'unknown':value.ahead===0?'merged':'unmerged'
      return value
    }
    const branches=[...all.values()].map(item=>{
      const classification=classes.get(item.id)||{state:'unknown',reason:review.error||'无法确认合并状态'}
      const open=pullRequests.items.filter(pr=>pr.source===item.name)
      const relatedPullRequests=pullRequests.observed.filter(pr=>pr.source===item.name)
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
        local:enriched(item.local),remotes:(item.remotes||[]).map(enriched),occupied,openPullRequests:open,relatedPullRequests,snapshot:item}
    })
    const {parsed,...publicRemote}=remote
    return {path:root,commonDir:common,checkedAt,identity:publicRemote,defaultBranch:review.defaultBranch||null,baseOid:review.baseOid||null,
      localDefault:review.localDefault||null,trackingDefault:review.trackingDefault||null,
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

async function scanProjects(projects,{roots=[],depth=3,keep,prs=false,protectedBranches={},protectedByCommon={},managedRepos=[],unresolvedManaged=[],identify=remoteIdentity,identityOptions={},listPullRequests=listRemote,sessionLookup}={}){
  if(!Array.isArray(projects)||!Array.isArray(roots)||(!projects.length&&!roots.length))throw Error('必须指定项目或发现目录')
  if(projects.some(p=>typeof p!=='string'||!path.isAbsolute(p))||roots.some(p=>typeof p!=='string'||!path.isAbsolute(p)))throw Error('项目和目录必须是绝对路径')
  const discovery=await discover(roots,{maxDepth:depth})
  const paths=[...new Set([...projects,...discovery.found].map(projectKey))]
  const keeps=Array.isArray(keep)?keep:keep?[keep]:[]
  if(keeps.some(p=>typeof p!=='string'||!path.isAbsolute(p)||!paths.some(x=>projectKey(x)===projectKey(p))))throw Error('保留路径不在本次扫描范围内')
  const results=[],verification={...identityOptions,cache:identityOptions.cache||new Map()}
  for(const folder of paths)results.push(await inspectProject(folder,{protectedBranch:protectedBranches[projectKey(folder)]||'',protectedByCommon,prs,identify,identityOptions:verification,listPullRequests,sessionLookup}))
  // A configured independent clone of a selected repository is part of the
  // safety boundary even when the caller did not explicitly request its rows.
  const targetIds=new Set(results.map(repo=>repo.identity?.identity).filter(Boolean))
  for(const managed of managedRepos){
    const key=projectKey(managed.path)
    if(!managed.identity||!targetIds.has(managed.identity)||results.some(repo=>projectKey(repo.path)===key))continue
    const guard=await inspectProject(key,{protectedBranch:protectedBranches[key]||'',protectedByCommon,prs,identify,identityOptions:verification,listPullRequests,sessionLookup})
    results.push({...guard,guardOnly:true})
  }
  // Build checkout indexes once. In particular, projectKey can perform a
  // synchronous realpath on Windows and must not run for every branch pair.
  const checkoutIndex=new Map(results.map(repo=>{
    const trees=new Map(),branches=new Map()
    for(const tree of repo.worktrees||[]){
      if(!trees.has(tree.branch))trees.set(tree.branch,[])
      trees.get(tree.branch).push(tree)
    }
    for(const branch of repo.branches||[])if(!branches.has(branch.name))branches.set(branch.name,branch)
    const guarded=protectedBranches[projectKey(repo.path)]||[]
    return [repo,{trees,branches,guarded:new Set(Array.isArray(guarded)?guarded:[guarded]),
      unknown:repo.identity?.status!=='known'||repo.remoteChecks?.some(r=>r.identity?.status!=='known'),
      uncertain:repo.status!=='known'||(repo.worktrees||[]).some(tree=>tree.status!=='known'),
      remotes:new Map((repo.remoteChecks||[]).map(r=>[r.remote,r.identity?.identity]))}]
  }))
  for(const repo of results)for(const branch of repo.branches||[]){
    if(repo.identity?.status!=='known'||branch.kind!=='branch')continue
    if(results.some(other=>other.path!==repo.path&&checkoutIndex.get(other).unknown)){
      branch.blockers.push('无法确认其他所选项目的远端身份');branch.state='unknown'
    }
    const related=new Set([repo.identity.identity,...branch.remotes.map(ref=>checkoutIndex.get(repo).remotes.get(ref.remote))].filter(Boolean))
    if(managedRepos.some(managed=>managed.branch===branch.name&&related.has(managed.identity))){
      branch.blockers.push('已关注的同一仓库将该分支设为同步目标');branch.state='blocked'
    }
    const occupied=[]
    for(const other of results){
      const sameOrigin=related.has(other.identity?.identity)
      const sharesRemote=other.remoteChecks?.some(r=>related.has(r.identity?.identity))
      if(other.path===repo.path||(!sameOrigin&&!sharesRemote))continue
      const index=checkoutIndex.get(other)
      if(index.uncertain){
        branch.blockers.push('同一仓库的其他检出状态无法核实');branch.state='unknown'
      }
      if(index.guarded.has(branch.name)){
        branch.blockers.push('同一仓库的其他检出将该分支设为同步目标');branch.state='blocked'
      }
      for(const tree of index.trees.get(branch.name)||[]){
        const upstream=index.branches.get(branch.name)?.local?.upstream
        const upstreamId=index.remotes.get(upstream?.remote)
        if(sameOrigin||!upstream||upstream.status==='unknown'||!upstreamId||related.has(upstreamId))occupied.push({project:other.path,path:tree.path,activity:tree.activity})
      }
    }
    if(occupied.length){
      branch.occupiedElsewhere=occupied
      branch.blockers.push('指定范围内的其他检出正在使用同名分支')
      branch.state='blocked'
    }
  }
  const warnings=[]
  const managedIssues=unresolvedManaged.filter(item=>Number.isSafeInteger(item?.index)&&item.index>0&&Array.isArray(item.reasons))
    .map(item=>({index:item.index,reasons:item.reasons.filter(reason=>['identity-unknown','common-dir-unknown'].includes(reason))}))
  if(unresolvedManaged.length){
    const indices=managedIssues.map(item=>item.index).join('、')
    warnings.push('无法核实'+(indices?'第 '+indices+' 个':'部分')+'已关注仓库的关联；请检查已关注仓库后重新审查。')
    for(const repo of results)for(const branch of repo.branches||[]){branch.state='unknown';branch.blockers.push('无法确认已关注仓库是否存在关联')}
  }
  return {schema:'git-branch-manager.scan.v1',readOnly:true,checkedAt:new Date().toISOString(),discovery,
    projects:results,independentClones:groupCheckouts(results,keep),managedFingerprint:managedFingerprint(managedRepos),managedIssues,warnings}
}

function stepsFor(item,scope){
  const steps=[]
  if(item.local?.worktree&&(scope==='local'||scope==='both'))steps.push({id:'worktree',kind:'worktree',path:item.local.worktree,dependsOn:[]})
  if(item.local&&!item.detached&&(scope==='local'||scope==='both'))steps.push({id:'local',kind:'local',ref:'refs/heads/'+item.name,oid:item.local.oid,dependsOn:steps.map(x=>x.id)})
  if(scope==='remote'||scope==='both')for(const remote of item.remotes||[])steps.push({id:'remote:'+remote.remote,kind:'remote',remote:remote.remote,ref:'refs/heads/'+item.name,oid:remote.oid,dependsOn:steps.filter(x=>x.kind!=='remote').map(x=>x.id)})
  return steps
}

function planCleanup(scan,scope='local'){
  if(!['local','remote','both'].includes(scope))throw Error('scope 必须是 local、remote 或 both')
  const candidates=[]
  for(const repo of scan.projects||[])for(const branch of repo.guardOnly?[]:repo.branches||[]){
    const steps=stepsFor(branch.snapshot,scope)
    const blockers=[...branch.blockers]
    if(steps.some(step=>step.kind==='local')&&branch.local?.deletion?.status!=='safe')blockers.push(branch.local?.deletion?.reason||'无法核实 Git 安全删除基准')
    if(scan.discovery?.truncated||scan.discovery?.errors?.length||scan.discovery?.skipped?.length)blockers.push('发现范围不完整，无法确认其他检出')
    if(!steps.length)blockers.push('所选范围没有引用')
    if(!['known','not_applicable'].includes(repo.pullRequests.status)&&repo.remoteChecks?.some(r=>r.kind!=='local'))blockers.push('删除前需确认未完成的合并请求；请使用 --prs')
    const leading=branch.local?.upstream?.leading
    const riskDetails=leading?.count?[{code:'ahead-of-upstream',requiresReview:true,...leading}]:[]
    if(leading?.count&&['unknown','unmerged'].includes(leading.status))blockers.push('无法证明领先上游的提交均已保留在默认分支')
    candidates.push({id:branch.id,project:repo.path,sourceId:branch.sourceId,name:branch.name,scope,baseOid:branch.baseOid,
      baseRef:branch.snapshot.baseRef||repo.defaultBranch,referenceOid:branch.local?.oid||branch.remotes[0]?.oid||null,
      worktree:branch.local?.worktree||null,occupiedElsewhere:branch.occupiedElsewhere||[],recommendation:branch.reason,risk:repo.pullRequests.status==='not_requested'?['合并请求状态未检查']:[],
      riskDetails,local:branch.local,relatedPullRequests:branch.relatedPullRequests||[],
      blockers:[...new Set(blockers)],steps,snapshot:branch.snapshot,prs:repo.pullRequests.status==='known'})
  }
  return {schema:'git-branch-manager.plan.v1',readOnly:true,createdAt:new Date().toISOString(),scope,candidates,
    projects:scan.projects.map(({path,commonDir,guardOnly,status,error,identity,defaultBranch,baseOid,localDefault,trackingDefault,remoteChecks,pullRequests,worktrees})=>({path,commonDir,guardOnly,status,error,identity,defaultBranch,baseOid,localDefault,trackingDefault,remoteChecks,pullRequests,worktrees})),
    managedFingerprint:scan.managedFingerprint,
    independentClones:scan.independentClones,discovery:scan.discovery,managedIssues:scan.managedIssues||[],warnings:scan.warnings||[]}
}

function validateSelection(plan,{ids,scope,remotes=[]}={}){
  if(plan?.schema!=='git-branch-manager.plan.v1'||!['local','remote','both'].includes(scope)||plan.scope!==scope||
    !Array.isArray(ids)||!ids.length||ids.length>500||new Set(ids).size!==ids.length||
    !Array.isArray(remotes)||new Set(remotes).size!==remotes.length||remotes.some(r=>typeof r!=='string'||!r||r.startsWith('-')))
    throw Error('必须明确指定计划、范围及不重复的候选；远程需单独选择')
  if(scope==='local'&&remotes.length)throw Error('仅本地范围不能选择远端')
  if(!Array.isArray(plan.candidates)||plan.candidates.length>10000)throw Error('计划无效')
  const selected=ids.map(id=>plan.candidates.find(c=>c.id===id))
  if(new Set(plan.candidates.map(c=>c.id)).size!==plan.candidates.length)throw Error('计划包含重复候选')
  if(selected.some(c=>!c||typeof c.project!=='string'||!path.isAbsolute(c.project)||c.id!==candidateId(c.project,c.sourceId)||
    c.snapshot?.id!==c.sourceId||c.snapshot?.name!==c.name||c.scope!==scope||
    JSON.stringify(c.steps)!==JSON.stringify(stepsFor(c.snapshot,scope))))throw Error('候选或步骤不属于计划，请重新审查')
  const available=new Set(selected.flatMap(c=>c.steps.filter(step=>step.kind==='remote').map(step=>step.remote)))
  if(available.size&&!remotes.length)throw Error('远程删除必须通过 --remote 单独指定远端')
  return selected
}

async function executePlan(plan,{ids,scope,remotes=[],protectedBranches={},protectedByCommon={},managedRepos=[],busyPaths=[],busyCommons=[],busyIdentities=[],report,onResult,identify=remoteIdentity,identityOptions={},listPullRequests=listRemote}={}){
  const selected=validateSelection(plan,{ids,scope,remotes})
  if(!Array.isArray(plan.projects)||plan.projects.length>10000)throw Error('计划缺少项目清单')
  if(plan.managedFingerprint!==managedFingerprint(managedRepos))throw Error('已关注仓库或同步目标已变化，请重新扫描。')
  if(new Set(plan.projects.map(p=>projectKey(p.path))).size!==plan.projects.length)throw Error('计划包含重复项目')
  if(plan.discovery?.truncated||plan.discovery?.errors?.length||plan.discovery?.skipped?.length)throw Error('原计划的发现范围不完整，请重新扫描。')
  if(plan.discovery?.roots?.length){
    const live=await discover(plan.discovery.roots,{maxDepth:plan.discovery.maxDepth})
    const before=(plan.discovery.found||[]).map(projectKey).sort(),after=live.found.map(projectKey).sort()
    if(live.truncated||live.errors.length||live.skipped.length||JSON.stringify(before)!==JSON.stringify(after))throw Error('发现范围已变化或无法完整确认，请重新扫描。')
  }
  const results=[]
  for(const candidate of selected){
    const steps=[],completed=[]
    const operations=candidate.steps.map(step=>({...step,status:step.kind==='remote'&&!remotes.includes(step.remote)?'not_selected':'pending'}))
    if(scope!=='remote'&&!candidate.steps.some(step=>step.kind==='local'))operations.push({id:'local',kind:'local',status:'not_present'})
    if(scope!=='local'&&!candidate.steps.some(step=>step.kind==='remote'))operations.push({id:'remote',kind:'remote',status:'not_present'})
    const entry={id:candidate.id,project:candidate.project,name:candidate.name,status:'skipped',completed,steps,operations}
    results.push(entry)
    const record=step=>{if(step.ended){steps[steps.length-1]=step;if(step.exit===0&&/^移除工作树 |^删除本地 |^删除已合并的本地 |^删除远端 /.test(step.label))completed.push(step.label)}else steps.push(step);report?.({...step,project:candidate.project,id:candidate.id})}
    try{
      if(candidate.blockers?.length)throw Error('计划中存在阻止原因：'+candidate.blockers.join('；'))
      if(candidate.snapshot?.local?.worktree)throw Error('工作树活动状态未知，保留该候选。')
      const common=projectKey((await git(candidate.project,['rev-parse','--path-format=absolute','--git-common-dir'])).trim())
      const direct=protectedBranches[projectKey(candidate.project)]||[]
      const configured=[...(Array.isArray(direct)?direct:[direct]),...(protectedByCommon[common]||[])]
      const plannedProject=plan.projects.find(p=>projectKey(p.path)===projectKey(candidate.project))
      if(!plannedProject||plannedProject.identity?.status!=='known'||plannedProject.commonDir!==common)throw Error('仓库身份或 Git 公共目录已变化，请重新审查。')
      const targets=operations.filter(op=>op.kind==='remote'&&op.status==='pending').map(op=>op.remote)
      const local=operations.some(op=>op.kind==='local'&&op.status==='pending')
      if(!local&&!targets.length)throw Error('没有选择此候选的实际步骤。')
      const relevant=new Set([plannedProject.identity.identity,...plannedProject.remoteChecks.filter(r=>targets.includes(r.remote)).map(r=>r.identity?.identity)].filter(Boolean))
      if(busyPaths.includes(projectKey(candidate.project))||busyCommons.includes(common)||busyIdentities.some(id=>relevant.has(id)))
        throw Error('相关仓库正在同步、已启用定时同步或状态无法确认；请停止后重新审查。')
      async function verifyContext(stage){
        const cache=new Map(),verification={...identityOptions,cache,fresh:false}
        const resolveIdentity=(folder,name)=>identify(folder,name,verification)
        for(const planned of plan.projects){
          if(planned.identity?.status!=='known')throw Error('无法确认其他所选项目的远端身份，请重新扫描。')
          const actual=await resolveIdentity(planned.path)
          if(actual.status!=='known'||actual.identity!==planned.identity.identity)throw Error('仓库远端身份已变化或无法验证，请重新审查。')
          const names=lineList(await git(planned.path,['remote'])).sort()
          const expected=(planned.remoteChecks||[]).map(r=>r.remote).sort()
          if(JSON.stringify(names)!==JSON.stringify(expected))throw Error('远端列表已变化，请重新审查。')
          const remoteIds=new Map()
          for(const checked of planned.remoteChecks||[]){
            const next=await resolveIdentity(planned.path,checked.remote)
            if(next.status!=='known'||checked.identity?.status!=='known'||next.identity!==checked.identity.identity)throw Error('远端仓库身份已变化或无法验证，请重新审查。')
            remoteIds.set(checked.remote,next.identity)
          }
          const sameOrigin=relevant.has(actual.identity)
          if(!sameOrigin&&![...remoteIds.values()].some(id=>relevant.has(id)))continue
          if(planned.status!=='known')throw Error('同一仓库的其他检出状态无法核实，请重新扫描。')
          const actualCommon=projectKey((await git(planned.path,['rev-parse','--path-format=absolute','--git-common-dir'])).trim())
          if(actualCommon!==planned.commonDir)throw Error('相关检出的 Git 公共目录已变化，请重新审查。')
          const trees=parseWorktrees(await git(planned.path,worktreeArgs))
          if(trees.some(tree=>tree.branch==='refs/heads/'+candidate.name)){
            const upstream=(await git(planned.path,['for-each-ref','--format=%(upstream:remotename)','refs/heads/'+candidate.name])).trim()
            if(sameOrigin||!upstream||!remoteIds.has(upstream)||relevant.has(remoteIds.get(upstream)))throw Error('相关检出正在使用同名分支，已保留。')
          }
          const previous=planned.worktrees||[]
          if(trees.length!==previous.length)throw Error('相关工作树列表已变化，请重新审查。')
          for(const tree of trees){
            const saved=previous.find(w=>projectKey(w.path)===projectKey(tree.worktree))
            if(!saved||tree.prunable||saved.oid!==(tree.HEAD||null)||saved.branch!==(tree.branch?.replace(/^refs\/heads\//,'')||null)||saved.locked!==!!tree.locked)
              throw Error('相关工作树位置、HEAD 或锁定状态已变化，请重新审查。')
            const state=await checkoutStatus(tree.worktree)
            if(state.status!=='known'||saved.status!=='known'||state.truncated||saved.truncated||state.modified!==saved.modified||state.untracked!==saved.untracked||state.ignored!==saved.ignored||
              JSON.stringify(state.files)!==JSON.stringify(saved.files))throw Error('相关工作树内容已变化或无法确认，请重新审查。')
          }
        }
        const names=lineList(await git(candidate.project,['remote']))
        const prs=await inspectPullRequests(candidate.project,names,{identify:resolveIdentity,list:listPullRequests})
        if(prs.status==='unknown')throw Error('无法确认合并请求状态。')
        const observed=prs.observed.filter(pr=>pr.source===candidate.name)
        if(JSON.stringify(observed)!==JSON.stringify(candidate.relatedPullRequests||[]))throw Error('合并请求状态已变化，请重新审查。')
        if(prs.items.some(pr=>pr.source===candidate.name))throw Error('分支存在未完成的合并请求。')
        const scan=await scanCleanup(candidate.project,configured,{only:candidate.sourceId,report:record})
        const current=scan.candidates.find(c=>c.id===candidate.sourceId)
        if(scan.unavailable||scan.partial||!current||current.readOnly||current.name!==candidate.name||
          scan.baseOid!==candidate.baseOid||scan.base!==candidate.baseRef||
          JSON.stringify(scan.localDefault)!==JSON.stringify(plannedProject.localDefault)||JSON.stringify(scan.trackingDefault)!==JSON.stringify(plannedProject.trackingDefault))
          throw Error('默认分支或本地主线已变化，请重新审查。')
        if(stage==='initial'||stage==='local'){
          if(identity(current)!==identity(candidate.snapshot))throw Error('计划后的分支、上游或远端状态已变化，请重新审查。')
        }else{
          const localDone=operations.some(op=>op.kind==='local'&&op.status==='completed')
          if(localDone?!!current.local:current.local?.oid!==candidate.snapshot.local?.oid)throw Error('本地分支已变化，请重新审查。')
          const deleted=new Set(operations.filter(op=>op.kind==='remote'&&op.status==='completed').map(op=>op.remote))
          if(JSON.stringify(current.remotes)!==JSON.stringify(candidate.snapshot.remotes.filter(r=>!deleted.has(r.remote))))throw Error('远端引用已变化，请重新审查。')
        }
        return current
      }
      const current=await verifyContext('initial')
      entry.status='running'
      await removeCandidate(candidate.project,configured,current,{report:record,remote:targets.length?targets:false,local,
        beforeStep:kind=>verifyContext(kind),onOperation:(op,status,error,effect)=>{
          const item=operations.find(step=>step.kind===op?.kind&&(step.kind!=='remote'||step.remote===op.remote))
          if(item){item.status=status;if(error)item.error=cleanError(error);if(effect)item.effect=effect}
        }})
      entry.status='succeeded'
    }catch(error){
      const failure=cleanError(error)
      entry.status=entry.status==='running'?'failed':'skipped'
      entry.error=failure
      entry.completed=[...new Set([...completed,...(error.completed||[])])]
      entry.recovery=entry.completed.length||operations.some(op=>op.effect&&op.effect!=='present')?'部分步骤已完成或状态待核对；核对当前引用和原始 OID 后再决定是否恢复，重新扫描后继续。':'保持现状，核对原因后重新扫描。'
    }
    for(const operation of operations)if(operation.status==='pending'){operation.status='skipped';operation.reason=entry.error?.message||'前置步骤未完成'}
    onResult?.(entry)
  }
  return {schema:'git-branch-manager.execution.v1',scope,finishedAt:new Date().toISOString(),results}
}

// Each map belongs to one read-only scan in one repository. Unknown counts
// stay unknown, including remote-only commits absent from the local clone.
async function completeCounts(items,base,counts,read) {
  const upstreams=new Map(), tips=new Set(), pairs=new Set()
  const valid=n=>Number.isSafeInteger(n)&&n>=0
  for(const item of items){
    for(const ref of [item.local,...item.remotes]){
      if(!ref)continue
      if(base){
        if(valid(ref.ahead)&&valid(ref.behind))counts.set(ref.oid,{ahead:ref.ahead,behind:ref.behind})
        else tips.add(ref.oid)
      }
      if(ref.upstream?.oid){
        const pair=ref.upstream.oid+'..'+ref.oid
        if(valid(ref.upstream.ahead))upstreams.set(pair,ref.upstream.ahead)
        else pairs.add(pair)
      }
    }
  }
  const tasks=[]
  for(const oid of tips)if(!counts.has(oid))tasks.push(async()=>{
    const result=await read(['rev-list','--left-right','--count',oid+'...'+base])
    if(!result.ok||!/^\d+\s+\d+$/.test(result.value.trim()))return
    const [ahead,behind]=result.value.trim().split(/\s+/).map(Number)
    if(valid(ahead)&&valid(behind))counts.set(oid,{ahead,behind})
  })
  for(const pair of pairs)if(!upstreams.has(pair))tasks.push(async()=>{
    const result=await read(['rev-list','--count',pair])
    if(result.ok&&/^\d+$/.test(result.value.trim())&&valid(Number(result.value)))upstreams.set(pair,Number(result.value))
  })
  let next=0
  async function worker(){
    while(next<tasks.length)await tasks[next++]()
  }
  await Promise.all(Array.from({length:Math.min(tasks.length,4)},worker))
  return upstreams
}

module.exports={completeCounts,candidateId,remoteIdentity,inspectPullRequests,checkoutStatus,inspectProject,discover,groupCheckouts,scanProjects,planCleanup,validateSelection,executePlan,cleanError,identity,removeCandidate}
