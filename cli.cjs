#!/usr/bin/env node
const {run,usage,projectKey}=require('./runtime/terminal.cjs')
const fs=require('node:fs'),path=require('node:path')
const publicRepo=repo=>repo&&Object.fromEntries(['path','branch','minutes','enabled','cleanupEnabled','status'].filter(key=>repo[key]!==undefined).map(key=>[key,repo[key]]))
// Existing read-only review remains available alongside the explicit plan workflow.
async function review(call,o) {
 const limit=Number(o.limit??8), page=Number(o.page??1)
 if(!Number.isSafeInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(page)||page<1||page>10000)usage('invalid page or limit')
 const projects=o.project?[o.project]:(await call('initial','terminal')).config.repos.map(r=>{
  try{return require('node:fs').realpathSync.native(r.path)}catch{return r.path}
 })
 if(!projects.length)projects.push(process.cwd())
 const reports=[]
 for(const project of projects){
  try {
   const {base,candidates,review,blocked,partial,remotes,error}=await call('cleanup-review',project)
   const matches=item=>(!o.id||o.id===item.id)&&(!o.search||item.name.toLowerCase().includes(o.search.toLowerCase()))
   const items=[]
   for(const item of candidates.filter(matches)){
    const {age,behind,reasons}=item.recommendation
    items.push({id:item.id,kind:'merged',readOnly:item.readOnly,name:item.name,age,behind,reasons,
     local:!!item.local&&!item.detached,worktree:item.local?.worktree||undefined,
     remotes:item.remotes.map(r=>r.remote)})
   }
   for(const item of review.filter(matches))items.push({...item,kind:'review'})
   if(o.id||o.search)for(const item of blocked.filter(matches))items.push({...item,kind:'blocked'})
   reports.push({project,base,...(partial&&{partial,error,unavailableRemotes:remotes.filter(r=>!r.ok)}),merged:candidates.length,review:review.length,blocked:blocked.length,
    more:items.length>limit*page,items:items.slice((page-1)*limit,page*limit)})
  } catch(e){
   if(projects.length===1)throw e
   reports.push({project,error:e.message,items:[]})
  }
 }
 return {schema:1,readOnly:true,page,reports}
}
const adapter={
 home:'repos', commands:['review','tasks','repos','branches','worktrees','changes','status','sync','add','configure','start','stop','cleanup-scan','cleanup-plan','cleanup-execute'],
 options:{project:{type:'string',multiple:true},id:{type:'string',multiple:true},root:{type:'string',multiple:true},remote:{type:'string',multiple:true},scope:{type:'string'},plan:{type:'string'},keep:{type:'string',multiple:true},depth:{type:'string'},prs:{type:'boolean'},branch:{type:'string'},minutes:{type:'string'}},
 normalizeOptions(cmd,o){
  const batch=['cleanup-scan','cleanup-plan','cleanup-execute'].includes(cmd)
  o.ids=o.id||[];o.id=o.ids[0]
  if(!batch&&o.ids.length>1)usage('only one --id is allowed')
  const projects=o.project||[]
  if(!batch&&projects.length>1)usage('only one --project is allowed')
  o.projects=projects.map(p=>path.resolve(p));o.project=batch?undefined:projects[0]
  o.roots=(o.root||[]).map(p=>path.resolve(p));o.remotes=o.remote||[]
  if(o.keep)o.keep=o.keep.map(p=>path.resolve(p))
  if(o.depth!==undefined){o.depth=Number(o.depth);if(!Number.isSafeInteger(o.depth)||o.depth<0||o.depth>8)usage('--depth must be 0 to 8')}
  if(o.minutes!==undefined){o.minutes=Number(o.minutes);if(!Number.isSafeInteger(o.minutes)||o.minutes<1||o.minutes>1440)usage('--minutes must be 1 to 1440')}
 },
 sanitizeError:require('./electron/cleanup.cjs').redact,
 exitCode(cmd,result){
  if(cmd==='cleanup-execute'&&result.results?.some(x=>x.status!=='succeeded'))return 3
  if(cmd==='sync'&&result.outcome&&result.outcome!=='succeeded')return 3
  if(['cleanup-scan','cleanup-plan'].includes(cmd)&&(result.projects?.some(x=>x.status==='unknown')||result.warnings?.length||result.discovery?.truncated||result.discovery?.errors?.length||result.discovery?.skipped?.length))return 3
  return 0
 },
 help:'cleanup-scan --project DIR [--project DIR] [--root DIR --depth N] [--prs] --json | cleanup-plan --project DIR [--root DIR] --scope local|remote|both [--prs] --json | cleanup-execute --plan FILE --id ID [--id ID] --scope local|remote|both [--remote NAME] --yes --json | add --project DIR [--branch NAME] [--minutes N] --yes | configure --project DIR --branch NAME [--minutes N] --yes | start --project DIR --branch NAME [--minutes N] --yes | stop --project DIR --yes | sync --project DIR [--branch NAME] --yes | review | tasks | repos | branches | worktrees | changes | status',
 hints:'Enter 分支   b 分支   w 工作树   c 变更   x 清理建议   t 任务   s 状态   / 搜索仓库',
 keys:{x:'review',t:'tasks',b:'branches',w:'worktrees',c:'changes',s:'status'},
 async query(call,cmd,o){
 if(cmd==='cleanup-scan'||cmd==='cleanup-plan'){
  if(!o.projects?.length&&!o.roots?.length)usage('至少指定一个 --project 或 --root')
  const options={roots:o.roots,depth:o.depth??3,prs:!!o.prs,...(o.keep&&{keep:o.keep})}
  if(cmd==='cleanup-plan'){
   if(!['local','remote','both'].includes(o.scope))usage('必须指定 --scope local|remote|both')
   return call('cleanup-plan-v2',o.projects,options,o.scope)
  }
  return call('cleanup-scan-v2',o.projects,options)
 }
 if(cmd==='cleanup-execute'){
  if(!o.yes||!o.plan||!o.ids?.length||!['local','remote','both'].includes(o.scope))usage('必须指定 --plan、--id、--scope 和 --yes')
  if(o.scope==='local'&&o.remotes?.length)usage('仅本地范围不能选择远端')
  const file=path.resolve(o.plan),stat=fs.statSync(file)
  if(!stat.isFile()||stat.size>16*1024*1024)usage('计划文件无效或过大')
  let plan;try{
   const bytes=fs.readFileSync(file),utf16=bytes[0]===0xff&&bytes[1]===0xfe
   plan=JSON.parse(bytes.toString(utf16?'utf16le':'utf8').replace(/^\uFEFF/,''))
  }catch{usage('计划不是有效 JSON')}
  try{require('./electron/cleanup-plan.cjs').validateSelection(plan,{ids:o.ids,scope:o.scope,remotes:o.remotes})}catch(error){usage(error.message)}
  return call('cleanup-execute-v2',plan,{ids:o.ids,scope:o.scope,remotes:o.remotes,background:false})
 }
 if(cmd==='review'||cmd==='next-review')return review(call,cmd==='next-review'?{...o,page:o.nextPage}:o)
 if(cmd==='tasks'||cmd==='task-detail')return call('cleanup-log',cmd==='task-detail'?o.taskId:o.id)
 if(['sync','add','configure','start','stop'].includes(cmd)&&(!o.project||!o.yes))usage('--project DIR --yes required')
 if(cmd==='add'){
  const options={...(o.branch!==undefined&&{branch:o.branch}),...(o.minutes!==undefined&&{minutes:o.minutes})}
  const result=await call('terminal-add',o.project,options)
  return result&&{repo:publicRepo(result.repo),branches:result.branches}
 }
 const {config,state}=await call('initial','terminal')
 const repos=config.repos.map(r=>publicRepo({...r,status:state.jobs[r.path]}))
 if(cmd==='repos')return repos.filter(r=>(!o.project||projectKey(r.path)===projectKey(o.project))&&r.path.toLowerCase().includes((o.search||'').toLowerCase()))
 const repo=repos.find(r=>projectKey(r.path)===projectKey(o.project||process.cwd()))
 if(cmd==='status')return repo||{path:o.project||process.cwd(),managed:false}
 if(['configure','start','stop','sync'].includes(cmd)&&!repo)throw Error('请先添加仓库')
 if(cmd==='configure'){
  if(o.branch===undefined&&o.minutes===undefined)usage('必须指定 --branch 或 --minutes')
  return publicRepo(await call('configure',{path:repo.path,branch:o.branch??repo.branch,minutes:o.minutes??repo.minutes}))
 }
 if(cmd==='start'){
  if(!o.branch)usage('启动定时同步必须明确指定 --branch')
  const result=await call('terminal-start',repo.path,{branch:o.branch,...(o.minutes!==undefined&&{minutes:o.minutes})})
  return {...result,repo:publicRepo(result.repo)}
 }
 if(cmd==='stop'){const result=await call('terminal-stop',repo.path);return {...result,repo:publicRepo(result.repo)}}
 if(cmd==='sync'){
 if(o.minutes!==undefined)usage('单次同步不接受 --minutes')
 if(o.branch!==undefined&&o.branch!==repo.branch)await call('configure',{path:repo.path,branch:o.branch,minutes:repo.minutes})
 return call('terminal-sync',repo.path)
 }
 return call('terminal-query',repo?.path||o.project||process.cwd(),cmd)
 },
 rows(name,data){
 if(name==='review'||name==='next-review')return data.reports.flatMap(r=>[
  {label:r.project+'  '+(r.partial?'部分远端不可用 · ':'')+(r.error||('已合并 '+r.merged+'  需复核 '+r.review+'  已保护 '+r.blocked)),value:{...r,items:undefined}},
  ...r.items.map(value=>({value,label:(value.kind==='merged'?'✓ 已合并  ':'? 需复核  ')+value.name+'   '+(value.reason||value.reasons.join(' · '))})),
  ...(r.more?[{label:'下一页 →',next:'next-review',opts:{nextPage:String(data.page+1),project:r.project}}]:[])
 ])
 if(name==='tasks'&&Array.isArray(data))return data.map(t=>({label:t.repo+'   '+t.processed+'/'+t.total+'  '+(t.current?.label||('失败 '+t.failed)),next:'task-detail',opts:{taskId:t.id}}))
 if(name==='repos')return data.map(r=>({project:r.path,next:'branches',opts:{project:r.path},label:r.branch.padEnd(20)+'  '+r.path+'   '+(r.status?.message||'')}))
 if(name==='branches')return data.branches.map(value=>({value,label:(value.local?.current?'* ':'  ')+value.name+'  '+value.remotes.map(r=>r.remote).join(' ')}))
 if(Array.isArray(data))return data.map(value=>({value,label:value.path||value.worktree||JSON.stringify(value)}))
 }
}
if(require.main===module)run(__dirname,adapter)
module.exports=adapter
