const test=require('node:test'),assert=require('node:assert/strict')
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os')
const {execFileSync,spawnSync}=require('node:child_process')
const {scanProjects,planCleanup,executePlan,remoteIdentity,inspectPullRequests}=require('./cleanup-plan.cjs')
process.env.CODEX_HOME=path.join(os.tmpdir(),'gbm-test-no-codex-'+process.pid)

async function fixture(t){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'gbm-plan-'))
  t.after(async()=>{if(path.dirname(root)===os.tmpdir()&&path.basename(root).startsWith('gbm-plan-'))await fs.rm(root,{recursive:true,force:true,maxRetries:5})})
  const remote=path.join(root,'origin.git'),repo=path.join(root,'first'),clone=path.join(root,'second'),wt=path.join(root,'linked')
  const run=(...args)=>execFileSync('git',args,{encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe']}).trim()
  const git=(...args)=>run('-C',repo,...args)
  run('init','--bare','--initial-branch=main',remote);run('clone',remote,repo)
  git('config','user.email','tests@example.org');git('config','user.name','Test')
  await fs.writeFile(path.join(repo,'.gitignore'),'ignored.txt\n');git('add','.');git('commit','-m','initial');git('push','-u','origin','main')
  return {root,repo,remote,clone,wt,run,git}
}

test('inventory separates independent clones and linked worktrees and preserves unknown data',async t=>{
  const f=await fixture(t),{repo,clone,wt,root,run,git}=f
  git('branch','merged');git('branch','safe');git('worktree','add','-b','occupied',wt,'main');git('push','origin','occupied')
  git('switch','-c','unmerged');git('commit','--allow-empty','-m','unmerged');git('switch','main')
  run('clone',f.remote,clone)
  run('-C',clone,'switch','-c','merged')
  await fs.writeFile(path.join(clone,'ignored.txt'),'do not delete')
  await fs.writeFile(path.join(wt,'new.txt'),'do not delete')
  const scan=await scanProjects([repo],{roots:[root],depth:2,keep:repo})
  assert.equal(scan.schema,'git-branch-manager.scan.v1')
  assert.equal(scan.projects.length,3)
  const first=scan.projects.find(p=>p.path===require('../runtime/terminal.cjs').projectKey(repo))
  assert.equal(first.defaultBranch,'main');assert.match(first.baseOid,/^[a-f0-9]{40,64}$/)
  assert.equal(first.branches.find(b=>b.name==='safe').state,'merged')
  assert.match(first.branches.find(b=>b.name==='merged').blockers.join(' '),/其他检出/)
  assert.equal(first.branches.find(b=>b.name==='unmerged').state,'blocked')
  assert.match(first.branches.find(b=>b.name==='occupied').blockers.join(' '),/占用/)
  const other=scan.projects.find(p=>p.path===require('../runtime/terminal.cjs').projectKey(clone))
  assert.ok(other.worktrees[0].ignored>0)
  assert.equal(scan.independentClones.length,1)
  assert.equal(scan.independentClones[0].status,'blocked')
  assert.equal(scan.independentClones[0].comparisons.filter(c=>c.checkoutType==='independent-clone').length,2)
  assert.equal(scan.independentClones[0].comparisons.filter(c=>c.checkoutType==='linked-worktree').length,1)
  assert.equal(await fs.readFile(path.join(clone,'ignored.txt'),'utf8'),'do not delete')
})

test('stale selected candidate is skipped and an independent candidate succeeds',async t=>{
  const {repo,git}=await fixture(t)
  git('branch','stale');git('branch','safe')
  const scan=await scanProjects([repo]),plan=planCleanup(scan,'local')
  const stale=plan.candidates.find(c=>c.name==='stale'),safe=plan.candidates.find(c=>c.name==='safe')
  assert.deepEqual(stale.blockers,[]);assert.deepEqual(safe.blockers,[])
  git('switch','-c','unmerged');git('commit','--allow-empty','-m','new');git('switch','main');git('branch','-f','stale','unmerged')
  const result=await executePlan(plan,{scope:'local',ids:[stale.id,safe.id]})
  assert.equal(result.results[0].status,'skipped');assert.equal(result.results[1].status,'succeeded')
  assert.ok(git('rev-parse','stale'));assert.throws(()=>git('rev-parse','--verify','refs/heads/safe'))
})

test('a changed default branch blocks a previously planned deletion even at the same object',async t=>{
  const {repo,remote,git,run}=await fixture(t)
  git('branch','safe');git('push','origin','main:alternate')
  const plan=planCleanup(await scanProjects([repo]),'local'),item=plan.candidates.find(c=>c.name==='safe')
  assert.deepEqual(item.blockers,[])
  run('-C',remote,'symbolic-ref','HEAD','refs/heads/alternate')
  const result=await executePlan(plan,{scope:'local',ids:[item.id]})
  assert.equal(result.results[0].status,'skipped');assert.ok(git('rev-parse','safe'))
})

test('remote changes and denial stop safely, reporting local completion',async t=>{
  const {repo,remote,git,run}=await fixture(t)
  git('branch','topic');git('push','origin','topic')
  let plan=planCleanup(await scanProjects([repo]),'both'),item=plan.candidates.find(c=>c.name==='topic')
  assert.deepEqual(item.steps.map(s=>s.kind),['local','remote'])
  await assert.rejects(executePlan(plan,{scope:'both',ids:[item.id]}),/远程/)
  git('switch','-c','new');git('commit','--allow-empty','-m','new');git('switch','main');git('push','origin','new:topic')
  let result=await executePlan(plan,{scope:'both',ids:[item.id],remotes:['origin']})
  assert.equal(result.results[0].status,'skipped');assert.ok(git('rev-parse','topic'))
  git('push','--force','origin','main:topic');run('-C',remote,'config','receive.denyDeletes','true')
  plan=planCleanup(await scanProjects([repo]),'both');item=plan.candidates.find(c=>c.name==='topic')
  result=await executePlan(plan,{scope:'both',ids:[item.id],remotes:['origin']})
  assert.equal(result.results[0].status,'failed');assert.match(result.results[0].completed.join(' '),/删除本地/)
  assert.equal(result.results[0].operations.find(op=>op.kind==='remote').status,'failed')
  assert.equal(result.results[0].operations.find(op=>op.kind==='remote').effect,'present')
  assert.throws(()=>git('rev-parse','--verify','refs/heads/topic'))
  assert.match(git('ls-remote','origin','refs/heads/topic'),/topic/)
})

test('a new independent-clone checkout requires review and protects its branch',async t=>{
  const {repo,remote,clone,run,git}=await fixture(t)
  git('branch','used');git('branch','independent');run('clone',remote,clone)
  const plan=planCleanup(await scanProjects([repo,clone]),'local')
  const used=plan.candidates.find(c=>c.name==='used'),other=plan.candidates.find(c=>c.name==='independent')
  assert.deepEqual(used.blockers,[])
  run('-C',clone,'switch','-c','used')
  const result=await executePlan(plan,{scope:'local',ids:[used.id,other.id]})
  assert.equal(result.results[0].status,'skipped');assert.match(result.results[0].error.message,/检出正在使用同名分支/)
  assert.equal(result.results[1].status,'skipped');assert.match(result.results[1].error.message,/工作树.*变化/)
  assert.ok(git('rev-parse','used'));assert.ok(git('rev-parse','independent'))
  const fresh=planCleanup(await scanProjects([repo,clone]),'local')
  const reviewed=fresh.candidates.find(c=>c.name==='independent')
  const retried=await executePlan(fresh,{scope:'local',ids:[reviewed.id]})
  assert.equal(retried.results[0].status,'succeeded')
  assert.ok(git('rev-parse','used'));assert.throws(()=>git('rev-parse','--verify','refs/heads/independent'))
})

test('one remote hook failure reports partial completion and does not stop independent candidates',async t=>{
  const {repo,remote,git}=await fixture(t)
  git('branch','reject');git('branch','allow');git('push','origin','reject','allow')
  const hook=path.join(remote,'hooks','pre-receive')
  await fs.writeFile(hook,'#!/bin/sh\nwhile read old new ref; do\n  if [ "$ref" = "refs/heads/reject" ]; then echo "policy rejected" >&2; exit 1; fi\ndone\nexit 0\n',{mode:0o755})
  const plan=planCleanup(await scanProjects([repo]),'both')
  const reject=plan.candidates.find(c=>c.name==='reject'),allow=plan.candidates.find(c=>c.name==='allow')
  const result=await executePlan(plan,{scope:'both',ids:[reject.id,allow.id],remotes:['origin']})
  assert.equal(result.results[0].status,'failed');assert.match(result.results[0].completed.join(' '),/删除本地 reject/)
  assert.equal(result.results[1].status,'succeeded')
  assert.match(git('ls-remote','origin','refs/heads/reject'),/reject/)
  assert.equal(git('ls-remote','origin','refs/heads/allow'),'')
})

test('CLI scans and executes only an explicitly selected local plan in an isolated profile',async t=>{
  const {repo,root,git}=await fixture(t);git('branch','selected');git('branch','untouched')
  const profile=path.join(root,'profile');await fs.mkdir(profile)
  const env={...process.env,HOME:profile,USERPROFILE:profile,APPDATA:path.join(profile,'app'),LOCALAPPDATA:path.join(profile,'local'),XDG_CONFIG_HOME:path.join(profile,'config')}
  const invoke=(...args)=>spawnSync(process.execPath,[path.resolve(__dirname,'../cli.cjs'),...args],{env,encoding:'utf8',windowsHide:true,timeout:180000})
  const scan=invoke('cleanup-scan','--project',repo,'--json')
  assert.equal(scan.status,0,scan.stderr);assert.equal(JSON.parse(scan.stdout).projects.length,1)
  const unknown=invoke('cleanup-scan','--project',path.join(root,'missing'),'--json')
  assert.equal(unknown.status,3,unknown.stderr);assert.equal(JSON.parse(unknown.stdout).projects[0].status,'unknown');assert.match(unknown.stderr,/部分项目/)
  const output=invoke('cleanup-plan','--project',repo,'--scope','local','--json')
  assert.equal(output.status,0,output.stderr)
  const plan=JSON.parse(output.stdout),item=plan.candidates.find(c=>c.name==='selected')
  assert.deepEqual(item.blockers,[])
  const file=path.join(root,'plan.json');await fs.writeFile(file,Buffer.concat([Buffer.from([0xff,0xfe]),Buffer.from(output.stdout,'utf16le')]))
  const manifest=require('../plugin.json'),base=path.resolve(__dirname,'..')
  const service=await require('../runtime/service.cjs').connect({root:base,manifest,dir:path.join(profile,'.config','hmck',manifest.id),
    cache:path.join(profile,'local','hmck',manifest.id),legacy:path.join(profile,'missing'),worker:path.join(base,'runtime','worker.cjs'),
    native:async()=>{throw Error('not confirmed')},event(){},failed(){}})
  try{
    const plugin=await service.call('cleanup-plan-v2',[repo],{roots:[],depth:3,prs:false},'local')
    const judgment=p=>p.candidates.map(c=>({id:c.id,name:c.name,blockers:c.blockers,steps:c.steps})).sort((a,b)=>a.id.localeCompare(b.id))
    assert.deepEqual(judgment(plugin),judgment(plan),'plugin service and CLI use the same decision')
  }finally{service.close()}
  const missing=invoke('cleanup-execute','--plan',file,'--id',item.id,'--scope','local','--json')
  assert.equal(missing.status,2);assert.ok(git('rev-parse','selected'))
  const executed=invoke('cleanup-execute','--plan',file,'--id',item.id,'--scope','local','--yes','--json')
  assert.equal(executed.status,0,executed.stderr);assert.equal(JSON.parse(executed.stdout).results[0].status,'succeeded')
  assert.throws(()=>git('rev-parse','--verify','refs/heads/selected'));assert.ok(git('rev-parse','untouched'))
})

test('CLI both scope executes only the references present in the reviewed plan',async t=>{
  const {repo,root,git}=await fixture(t)
  git('branch','local-only');git('push','origin','main:remote-only')
  git('branch','both');git('push','origin','both')
  const profile=path.join(root,'profile');await fs.mkdir(profile)
  const env={...process.env,HOME:profile,USERPROFILE:profile,APPDATA:path.join(profile,'app'),LOCALAPPDATA:path.join(profile,'local'),XDG_CONFIG_HOME:path.join(profile,'config')}
  const invoke=(...args)=>spawnSync(process.execPath,[path.resolve(__dirname,'../cli.cjs'),...args],{env,encoding:'utf8',windowsHide:true,timeout:180000})
  const output=invoke('cleanup-plan','--project',repo,'--scope','both','--json')
  assert.equal(output.status,0,output.stderr)
  const plan=JSON.parse(output.stdout),file=path.join(root,'both-plan.json')
  await fs.writeFile(file,output.stdout)
  for(const [name,remote] of [['local-only',false],['remote-only',true],['both',true]]){
    const item=plan.candidates.find(c=>c.name===name)
    assert.deepEqual(item.blockers,[])
    const args=['cleanup-execute','--plan',file,'--id',item.id,'--scope','both','--yes','--json']
    if(remote)args.push('--remote','origin')
    const output=invoke(...args)
    assert.equal(output.status,0,output.stderr)
    const result=JSON.parse(output.stdout).results[0]
    assert.equal(result.status,'succeeded')
    assert.equal(result.operations.find(op=>op.kind==='local').status,name==='remote-only'?'not_present':'completed')
    assert.equal(result.operations.find(op=>op.kind==='remote').status,name==='local-only'?'not_present':'completed')
  }
  assert.throws(()=>git('rev-parse','--verify','refs/heads/local-only'))
  assert.throws(()=>git('rev-parse','--verify','refs/heads/both'))
  assert.equal(git('ls-remote','origin','refs/heads/remote-only'),'')
  assert.equal(git('ls-remote','origin','refs/heads/both'),'')
})

test('remote-only execution preserves local branch and credential-like URLs are not exposed',async t=>{
  const {repo,git}=await fixture(t)
  git('branch','topic');git('push','origin','topic')
  const plan=planCleanup(await scanProjects([repo]),'remote'),item=plan.candidates.find(c=>c.name==='topic')
  const result=await executePlan(plan,{scope:'remote',ids:[item.id],remotes:['origin']})
  assert.equal(result.results[0].status,'succeeded');assert.ok(git('rev-parse','topic'))
  assert.equal(git('ls-remote','origin','refs/heads/topic'),'')
  git('remote','set-url','origin','https://name:secret-token@example.invalid/team/repo.git')
  const identity=await remoteIdentity(repo,'origin',{lookupGitlab:async()=>{throw Error('unavailable')}})
  assert.equal(identity.status,'unknown');assert.doesNotMatch(JSON.stringify(identity),/secret-token|name:/)
})

test('a rejected confirmation never starts the batch operation',async t=>{
  const {repo,root,git}=await fixture(t);git('branch','keep')
  const methods={}
  await require('./backend.cjs').start({handle:(name,fn)=>methods[name]=fn,emit(){},dir:path.join(root,'config'),cache:path.join(root,'cache'),legacy:path.join(root,'missing')})
  const plan=await methods['cleanup-plan-v2'](null,[repo],{roots:[],depth:3,prs:false},'local')
  const item=plan.candidates.find(c=>c.name==='keep')
  await assert.rejects(methods['cleanup-execute-v2'](async()=>({response:0}),plan,{ids:[item.id],scope:'local',remotes:[]}),/取消/)
  assert.ok(git('rev-parse','keep'))
})

test('excluded discovery paths make the plan read-only and block execution',async t=>{
  const {root,repo,git}=await fixture(t);git('branch','keep')
  await fs.mkdir(path.join(repo,'node_modules'))
  const scan=await scanProjects([repo],{roots:[root],depth:2})
  assert.ok(scan.discovery.skipped.some(p=>p.endsWith('node_modules')))
  const plan=planCleanup(scan,'local'),item=plan.candidates.find(c=>c.name==='keep')
  assert.match(item.blockers.join(' '),/范围不完整/)
  await assert.rejects(executePlan(plan,{scope:'local',ids:[item.id]}),/范围不完整/)
  assert.ok(git('rev-parse','keep'))
})

test('open pull requests and unavailable remotes are reported without guessing',async()=>{
  const result=await inspectPullRequests('unused',['origin','mirror'],{
    identify:async(_,name)=>({parsed:{name}}),
    list:async remote=>remote.name==='origin'?{items:[{id:7,source:'topic',target:'main',state:'open'},{id:8,source:'done',target:'main',state:'merged'}]}:{error:'认证或网络不可用'}
  })
  assert.equal(result.status,'unknown')
  assert.deepEqual(result.items,[{remote:'origin',id:7,source:'topic',target:'main'}])
  assert.equal(result.checks[1].status,'unknown')
})
