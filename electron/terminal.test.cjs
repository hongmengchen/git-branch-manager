const test=require('node:test'),assert=require('node:assert/strict')
const {query}=require('../cli.cjs')
test('terminal Git queries do not restore timers, writes require confirmation',async()=>{
 const project=process.cwd(),calls=[]
 const call=async(...args)=>{
  calls.push(args)
  if(args[0]==='initial')return {config:{repos:[{path:project}]},state:{jobs:{}}}
  return {message:'ok'}
 }
 await assert.rejects(query(call,'add',{project}))
 await assert.rejects(query(call,'sync',{project}))
 assert.equal(calls.length,0)
 await query(call,'changes',{project})
 assert.deepEqual(calls,[['initial','terminal'],['terminal-query',project,'changes']])
 await query(call,'sync',{project,yes:true})
 assert.deepEqual(calls.at(-1),['terminal-sync',project])
})

test('terminal commands select branches explicitly and keep one-shot and scheduled sync distinct',async()=>{
 const project=process.cwd(),calls=[]
 const call=async(...args)=>{
  calls.push(args)
  if(args[0]==='initial')return {config:{repos:[{path:project,branch:'main',minutes:15}]},state:{jobs:{}}}
  if(args[0]==='terminal-add')return {repo:{path:project},branches:['main'],config:{private:'not returned'}}
  return {outcome:'succeeded'}
 }
 const added=await query(call,'add',{project,branch:'main',minutes:7,yes:true})
 assert.deepEqual(added,{repo:{path:project},branches:['main']})
 assert.deepEqual(calls.at(-1),['terminal-add',project,{branch:'main',minutes:7}])
 await query(call,'start',{project,branch:'main',minutes:7,yes:true})
 assert.deepEqual(calls.at(-1),['terminal-start',project,{branch:'main',minutes:7}])
 await query(call,'sync',{project,branch:'feature',yes:true})
 assert.deepEqual(calls.slice(-2),[['configure',{path:project,branch:'feature',minutes:15}],['terminal-sync',project]])
 await query(call,'stop',{project,yes:true})
 assert.deepEqual(calls.at(-1),['terminal-stop',project])
 await assert.rejects(query(call,'start',{project,yes:true}),/--branch/)
 assert.equal(require('../cli.cjs').exitCode('sync',{outcome:'skipped'}),3)
})

test('a temporary repository can be configured, started and stopped without touching real settings',async t=>{
 const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os')
 const {execFileSync}=require('node:child_process'),{setTimeout:delay}=require('node:timers/promises')
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'gbm-cli-sync-'))
 const methods={},checks=[],events=[]
 let managed=''
 t.after(async()=>{
  if(managed&&methods['terminal-stop'])await methods['terminal-stop'](null,managed).catch(()=>{})
  if(path.dirname(root)===os.tmpdir()&&path.basename(root).startsWith('gbm-cli-sync-'))await fs.rm(root,{recursive:true,force:true,maxRetries:5})
 })
 const repo=path.join(root,'repo'),run=(...args)=>execFileSync('git',args,{encoding:'utf8',stdio:['ignore','pipe','pipe'],windowsHide:true}).trim()
 await fs.mkdir(repo);run('-C',repo,'init','-b','main');run('-C',repo,'config','user.name','Test');run('-C',repo,'config','user.email','test@example.org')
 run('-C',repo,'commit','--allow-empty','-m','initial');run('-C',repo,'branch','feature')
 let message='已是最新：feature'
 const busy=await require('./backend.cjs').start({dir:path.join(root,'config'),cache:path.join(root,'cache'),legacy:path.join(root,'missing'),
  handle:(name,fn)=>methods[name]=fn,emit:(name,value)=>events.push({name,value}),syncRunner:async r=>{checks.push(r.branch);return message}})
 const added=await methods['terminal-add'](null,repo,{branch:'feature',minutes:7})
 managed=added.repo.path
 assert.equal(added.repo.branch,'feature');assert.equal(added.repo.enabled,false)
 await assert.rejects(methods['terminal-add'](null,repo,{branch:'missing'}),/有效的本地分支/)
 const started=await methods['terminal-start'](null,added.repo.path,{branch:'feature',minutes:7})
 assert.equal(started.running,true)
 for(let i=0;i<40&&!checks.length;i++)await delay(25)
 assert.deepEqual(checks,['feature'])
 for(let i=0;i<40&&events.at(-1)?.value?.jobs?.[added.repo.path]?.busy;i++)await delay(25)
 assert.equal(busy(),true,'an explicitly started CLI scheduler keeps its worker alive')
 await assert.rejects(methods['terminal-start'](null,added.repo.path,{branch:'main'}),/先停止/)
 await methods['terminal-stop'](null,added.repo.path)
 for(let i=0;i<40&&busy();i++)await delay(25)
 assert.equal(busy(),false)
 message='同步失败：https://person:private-token@example.invalid/repo.git'
 const result=await methods['terminal-sync'](null,added.repo.path)
 assert.equal(result.outcome,'failed');assert.doesNotMatch(JSON.stringify(result),/private-token|person:/)
 const saved=JSON.parse(await fs.readFile(path.join(root,'config','settings.json'),'utf8'))
 assert.equal(saved.repos[0].branch,'feature');assert.equal(saved.repos[0].minutes,7);assert.equal(saved.repos[0].enabled,false)
})

test('CLI start keeps its isolated worker running until CLI stop',async t=>{
 const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os')
 const {execFileSync,spawnSync}=require('node:child_process'),{setTimeout:delay}=require('node:timers/promises')
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'gbm-cli-worker-'))
 const repo=path.join(root,'repo'),app=path.join(root,'fixture-app'),profile=path.join(root,'profile')
 await fs.mkdir(repo);await fs.mkdir(app);await fs.mkdir(profile)
 const run=(...args)=>execFileSync('git',args,{encoding:'utf8',stdio:['ignore','pipe','pipe'],windowsHide:true}).trim()
 run('-C',repo,'init','-b','main');run('-C',repo,'config','user.name','Test');run('-C',repo,'config','user.email','test@example.org')
 run('-C',repo,'commit','--allow-empty','-m','initial');run('-C',repo,'branch','feature')
 const manifest={...require('../plugin.json'),backend:'fixture.cjs'}
 await fs.writeFile(path.join(app,'plugin.json'),JSON.stringify(manifest))
 await fs.writeFile(path.join(app,'fixture.cjs'),`const backend=require(${JSON.stringify(path.resolve(__dirname,'backend.cjs'))});exports.start=options=>backend.start({...options,syncRunner:async()=>"已是最新：fixture"})`)
 await fs.writeFile(path.join(app,'cli.cjs'),`require(${JSON.stringify(path.resolve(__dirname,'../runtime/terminal.cjs'))}).run(__dirname,require(${JSON.stringify(path.resolve(__dirname,'../cli.cjs'))}))`)
 const env={...process.env,HOME:profile,USERPROFILE:profile,APPDATA:path.join(profile,'app'),LOCALAPPDATA:path.join(profile,'local'),CODEX_HOME:path.join(profile,'codex')}
 const invoke=(...args)=>spawnSync(process.execPath,[path.join(app,'cli.cjs'),...args],{env,encoding:'utf8',windowsHide:true,timeout:60000})
 let started=false
 t.after(async()=>{
  if(started)invoke('stop','--project',repo,'--yes','--json')
  await delay(700)
  if(path.dirname(root)===os.tmpdir()&&path.basename(root).startsWith('gbm-cli-worker-'))await fs.rm(root,{recursive:true,force:true,maxRetries:5})
 })
 let result=invoke('add','--project',repo,'--branch','feature','--minutes','7','--yes','--json')
 assert.equal(result.status,0,result.stderr);assert.equal(JSON.parse(result.stdout).repo.branch,'feature')
 result=invoke('start','--project',repo,'--branch','feature','--yes','--json')
 assert.equal(result.status,0,result.stderr);assert.equal(JSON.parse(result.stdout).running,true);started=true
 await delay(900)
 result=invoke('status','--project',repo,'--json')
 assert.equal(result.status,0,result.stderr);assert.equal(JSON.parse(result.stdout).status.running,true,'worker survives the invoking CLI')
 result=invoke('stop','--project',repo,'--yes','--json')
 assert.equal(result.status,0,result.stderr);assert.equal(JSON.parse(result.stdout).running,false);started=false
})
