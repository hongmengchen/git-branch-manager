#!/usr/bin/env node
const {run,usage,projectKey}=require('./runtime/terminal.cjs')
const adapter={
 home:'repos', commands:['repos','branches','worktrees','changes','status','sync','add'],
 help:'repos | branches | worktrees | changes | status | add --project DIR --yes | sync --project DIR --yes',
 hints:'Enter 分支   b 分支   w 工作树   c 变更   s 状态   / 搜索仓库',
 keys:{b:'branches',w:'worktrees',c:'changes',s:'status'},
 async query(call,cmd,o){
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
 if(name==='repos')return data.map(r=>({project:r.path,next:'branches',opts:{project:r.path},label:r.branch.padEnd(20)+'  '+r.path+'   '+(r.status?.message||'')}))
 if(name==='branches')return data.branches.map(value=>({value,label:(value.local?.current?'* ':'  ')+value.name+'  '+value.remotes.map(r=>r.remote).join(' ')}))
 if(Array.isArray(data))return data.map(value=>({value,label:value.path||value.worktree||JSON.stringify(value)}))
 }
}
if(require.main===module)run(__dirname,adapter)
module.exports=adapter
