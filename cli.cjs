#!/usr/bin/env node
const {run,usage,projectKey}=require('./runtime/terminal.cjs')
// Read-only adapter. The desktop is the only entry that can confirm removal.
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
 home:'repos', commands:['review','tasks','repos','branches','worktrees','changes','status','sync','add'],
 help:'review [--project DIR] [--limit 8] [--page N] [--search TEXT] [--id ID] | tasks [--id ID] | repos | branches | worktrees | changes | status | add --project DIR --yes | sync --project DIR --yes',
 hints:'Enter 分支   b 分支   w 工作树   c 变更   x 清理建议   t 任务   s 状态   / 搜索仓库',
 keys:{x:'review',t:'tasks',b:'branches',w:'worktrees',c:'changes',s:'status'},
 async query(call,cmd,o){
 if(cmd==='review'||cmd==='next-review')return review(call,cmd==='next-review'?{...o,page:o.nextPage}:o)
 if(cmd==='tasks'||cmd==='task-detail')return call('cleanup-log',cmd==='task-detail'?o.taskId:o.id)
 if(['sync','add'].includes(cmd)&&(!o.project||!o.yes))usage('--project DIR --yes required')
 if(cmd==='add')return call('terminal-add',o.project)
 const {config,state}=await call('initial','terminal')
 const repos=config.repos.map(r=>({...r,status:state.jobs[r.path]}))
 if(cmd==='repos')return repos.filter(r=>(!o.project||projectKey(r.path)===projectKey(o.project))&&r.path.toLowerCase().includes((o.search||'').toLowerCase()))
 const repo=repos.find(r=>projectKey(r.path)===projectKey(o.project||process.cwd()))
 if(cmd==='status')return repo||{path:o.project||process.cwd(),managed:false}
 if(cmd==='sync'){
 if(!repo)throw Error('请先添加仓库')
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
