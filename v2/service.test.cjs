const test=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs/promises')
const path=require('node:path')
const os=require('node:os')
const net=require('node:net')
const {randomUUID}=require('node:crypto')
const {execFileSync}=require('node:child_process')
const {setTimeout:delay}=require('node:timers/promises')
const {assertV1Offline}=require('../electron/legacy-sync.cjs')
const {completeCounts}=require('../electron/cleanup-plan.cjs')
const {listBranches}=require('../electron/branches.cjs')
const manifest=require('./plugin.json')

async function temp(t){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'gbm-v2-'))
  t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:5}))
  return root
}

async function fixture(t,restore=false,overrides={}){
  const root=await temp(t),dir=path.join(root,manifest.id),cache=path.join(dir,'runtime')
  const legacy=path.join(root,'old-settings.json'),repo=path.join(root,'repo')
  await fs.mkdir(repo)
  const git=(...args)=>execFileSync('git',['-C',repo,...args],{encoding:'utf8',windowsHide:true,
    env:{...process.env,GIT_CONFIG_GLOBAL:path.join(root,'empty'),GIT_CONFIG_NOSYSTEM:'1',GIT_ALLOW_PROTOCOL:'file'}}).trim()
  git('init','--quiet','-b','main')
  git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','--quiet','--allow-empty','-m','base')
  const folder=git('rev-parse','--show-toplevel')
  const settings=JSON.stringify({repos:[{path:folder,branch:'main',minutes:5,enabled:true}]})
  await fs.writeFile(legacy,settings)
  if(restore){await fs.mkdir(dir);await fs.writeFile(path.join(dir,'settings.json'),settings)}
  const methods=new Map(),events=[],timers=new Set(),calls=[],checks=[]
  const old=path.join(root,'fake-v1')
  await fs.mkdir(old)
  const native=async(action,value)=>{
    calls.push({action,value})
    if(action==='directory')return {filePaths:[repo],canceled:false}
    if(action==='confirm')return {response:0}
    throw Error('unexpected native action')
  }
  const busy=await require('../electron/backend.cjs').start({dir,cache,legacy,generation:2,
    emit:(name,value)=>events.push({name,value:structuredClone(value)}),
    handle:(method,fn)=>{assert(!methods.has(method));methods.set(method,fn)},
    checkV1:()=>assertV1Offline(old),
    syncRunner:async repo=>{checks.push(repo.path);return '已是最新：模拟'},
    setTimer:(tick,ms)=>{const timer={tick,ms};timers.add(timer);return timer},
    clearTimer:timer=>timers.delete(timer),...overrides})
  t.after(()=>busy.dispose())
  const call=(method,...args)=>methods.get(method)(native,...args)
  async function settled(){
    for(let i=0;i<500;i++){
      const job=(await call('initial','terminal')).state.jobs[folder]
      if(!job?.busy&&!(await call('branches',folder,'')).refreshing)return job
      await delay(10)
    }
    throw Error('等待任务超时')
  }
  return {call,dir,repo,git,root,legacy,folder,methods,events,timers,calls,checks,busy,old,settled}
}

test('linked preview retains checked-out associations but never issues a token or archives a session',async t=>{
  const {root,repo,git,call,methods,calls}=await fixture(t)
  const remote=path.join(root,'remote.git'),other=path.join(root,'other')
  git('clone','--quiet','--bare',repo,remote)
  git('remote','add','origin',remote)
  git('branch','merged')
  git('worktree','add','--quiet','-b','occupied',other)
  const oid=git('rev-parse','HEAD')
  const observed=await call('git.cleanup.preview',other)
  assert.equal(observed.candidate.id,'branch:occupied')
  assert.equal(observed.candidate.local.oid,oid)
  assert.match(observed.block,/工作树/)
  const merged=await call('git.cleanup.preview',repo,'branch:merged')
  for(const p of [observed,merged]){
    assert.equal(p.token,undefined)
    assert.equal(p.readOnly,true)
    assert.equal(p.candidate.readOnly,true)
    assert.match(p.block,/仅供查看/)
    await assert.rejects(methods.get('git.cleanup.execute')(async action=>{calls.push(action);return true},randomUUID(),[]),/仅供查看/)
  }
  assert.deepEqual(calls,[])
  assert.equal(git('rev-parse','refs/heads/merged'),oid)
  assert.equal(git('rev-parse','refs/heads/occupied'),oid)
  assert.ok((await fs.stat(other)).isDirectory())
  git('remote','remove','origin')
  const offline=await call('git.cleanup.preview',other)
  assert.match(offline.block,/origin/)
  assert.equal(offline.candidate.readOnly,true)
  const local=await call('git.cleanup.preview',repo,'branch:merged')
  assert.equal(local.candidate.local.oid,oid)
  assert.equal(local.readOnly,true)
  assert.equal(local.token,undefined)
  assert.match(local.block,/origin/)
  await assert.rejects(call('git.cleanup.preview',repo,'branch:merged~0'))
  assert.deepEqual(calls,[])
})

async function simulateV1(cache){
  const token=randomUUID()
  await fs.writeFile(path.join(cache,'endpoint'),token)
  const pipe=process.platform==='win32'?'\\\\.\\pipe\\hmck-'+token:path.join(cache,'worker.sock')
  const server=net.createServer(client=>client.end())
  await new Promise((resolve,reject)=>server.once('error',reject).listen(pipe,resolve))
  return ()=>new Promise(resolve=>server.close(resolve))
}

test('no migration, full v2 API and safe native actions on a temporary worktree',async t=>{
  const {methods,call,folder,repo,checks,timers,calls,events,legacy,settled}=await fixture(t)
  assert.equal(manifest.protocol,2)
  assert.deepEqual(manifest.methods, ['initial','git.import',...require('../plugin.json').methods.slice(1)])
  assert.deepEqual([...methods.keys()].sort(),[...manifest.methods].sort())
  assert.deepEqual((await call('initial','terminal')).config.repos,[])
  assert.equal(timers.size,0)
  const added=await call('choose')
  assert.equal(added.repo.enabled,false)
  assert.deepEqual(checks,[])
  assert.equal((await call('terminal-query',repo,'branches')).base,'main')
  await fs.writeFile(path.join(repo,'test.txt'),'test')
  assert.equal(await call('change-action',folder,'test.txt','trash'),false)
  assert.equal(await fs.readFile(path.join(repo,'test.txt'),'utf8'),'test')
  assert.deepEqual(calls.map(c=>c.action),['directory','confirm'])
  assert.equal(JSON.parse(await fs.readFile(legacy)).repos[0].enabled,true)
  await settled()
  assert.ok(events.some(e=>e.name==='state'&&e.value.repos?.length===1))
  assert.ok(events.some(e=>e.name==='branch-index'&&e.value.folder===folder))
})

test('only desktop initialization restores once, live v1 blocks manual and scheduled writes, stale endpoint recovers',async t=>{
  const {call,busy,folder,old,checks,timers,settled}=await fixture(t,true)
  await call('initial','terminal')
  assert.equal(timers.size,0)
  const close=await simulateV1(old)
  try{
    await Promise.all([call('initial'),call('initial')])
    const job=await settled()
    assert.equal(job.running,true)
    assert.match(job.syncResult.message,/旧版 Git 后台/)
    assert.equal(timers.size,3)
    assert.equal((await call('terminal-sync',folder)).outcome,'failed')
    await [...timers].find(x=>x.ms===300000).tick()
    assert.deepEqual(checks,[])
  }finally{await close()}
  await [...timers].find(x=>x.ms===300000).tick()
  assert.deepEqual(checks,[folder])
  assert.equal((await call('terminal-sync',folder)).outcome,'succeeded')
  await call('terminal-stop',folder)
  assert.equal(timers.size,2)
  await settled()
  assert.equal(busy(),false)
  busy.dispose();busy.dispose()
  assert.equal(timers.size,0)
  if(process.platform==='win32'){
    await fs.writeFile(path.join(old,'endpoint'),'bad')
    await assert.rejects(assertV1Offline(old),/无法核实/)
  }
})

test('batch counts use a snapshot by OID, deduplicate aliases and fall back on old Git',async()=>{
  const base='a'.repeat(40),tip='b'.repeat(40),outdated='c'.repeat(40)
  async function scan(mode){
    let pairs=0,batches=0
    const run=async(_,args)=>{
      if(args[0]==='remote')return 'origin'
      if(args[0]==='worktree'||args[0]==='reflog'||args[0]==='symbolic-ref')return ''
      if(args[0]==='rev-list'){
        pairs++
        assert.equal(args.at(-1),base+'...'+tip)
        return '1 2'
      }
      if(args[1].includes('ahead-behind:')){
        batches++
        if(mode==='old')throw Object.assign(Error('unsupported'),{stderr:'unknown field ahead-behind'})
        return (mode==='moved'?outdated:tip)+'\0'+'2 1'
      }
      return ['refs/heads/main\0'+base+'\0\0*',...Array.from({length:200},(_,i)=>'refs/remotes/origin/b'+i+'\0'+tip+'\0\0 ')].join('\n')
    }
    const result=await listBranches('fixture','main','',run)
    assert.equal(batches,1)
    assert.equal(pairs,mode==='new'?0:1)
    for(const branch of result.branches.slice(1))assert.deepEqual(branch.remotes[0].comparison,{ahead:2,behind:1})
    return result
  }
  const modern=await scan('new')
  assert.deepEqual(await scan('moved'),modern)
  assert.deepEqual(await scan('old'),modern)
})

test('cleanup inventory reuses covered tips, bounds fallback concurrency and preserves unknown results',async()=>{
  const rows=Array.from({length:50},(_,i)=>({local:{oid:String(i%10),upstream:{oid:'up'}},remotes:[{oid:'known'}]}))
  const counts=new Map([['known',{ahead:12,behind:0}]])
  const calls=new Set()
  let active=0,peak=0
  const upstreams=await completeCounts(rows,'base',counts,async args=>{
    const key=args.at(-1)
    assert(!calls.has(key))
    calls.add(key);peak=Math.max(peak,++active)
    await delay(1);active--
    if(key==='0...base')return {ok:false}
    if(key==='up..0')return {ok:true,value:'NaN'}
    return {ok:true,value:key.includes('...')?'1 3':'4'}
  })
  assert.equal(peak,4)
  assert.equal(calls.size,20)
  assert.equal(counts.has('0'),false)
  assert.equal(upstreams.has('up..0'),false)
  assert.equal(upstreams.get('up..2'),4)
  assert.deepEqual(counts.get('1'),{ahead:1,behind:3})
})

test('stopping or disposing invalidates queued timer ticks and checks still waiting for v1',async t=>{
  const probe=Promise.withResolvers(),started=Promise.withResolvers()
  const {call,folder,checks,timers,busy,settled}=await fixture(t,true,{
    checkV1:()=>{started.resolve();return probe.promise}
  })
  await call('initial')
  await started.promise
  const stale=[...timers].find(x=>x.ms===300000)
  await call('terminal-stop',folder)
  probe.resolve()
  await settled()
  await stale.tick()
  assert.deepEqual(checks,[])
  await call('terminal-start',folder,{branch:'main'})
  await settled()
  const next=[...timers].find(x=>x.ms===300000)
  await stale.tick()
  busy.dispose()
  await next.tick()
  assert.deepEqual(checks,[folder])
})

test('v1 starting during a v2 sync cannot write through another worktree of the same repository',async t=>{
  const gate=Promise.withResolvers(),entered=Promise.withResolvers()
  const {root,call,folder,git}=await fixture(t,true,{
    syncRunner:async()=>{entered.resolve();await gate.promise;return '已是最新'}
  })
  const other=path.join(root,'second')
  git('worktree','add','--quiet','-b','second',other)
  const legacy=new Map(),writes=[]
  const busy=await require('../electron/backend.cjs').start({dir:path.join(root,'cfg1'),cache:path.join(root,'old-cache'),
    handle:(name,fn)=>legacy.set(name,fn),emit:()=>{},syncRunner:async repo=>{writes.push(repo.path);return '已是最新'}})
  t.after(()=>busy.dispose())
  const {repo}=await legacy.get('terminal-add')(null,other)
  const sync=()=>legacy.get('terminal-sync')(null,repo.path)
  const pending=call('terminal-sync',folder)
  await entered.promise
  try{
    const blocked=await sync()
    assert.equal(blocked.outcome,'failed')
    assert.match(blocked.message,/同步中/)
    assert.deepEqual(writes,[])
  }finally{gate.resolve();await pending}
  assert.equal((await sync()).outcome,'succeeded')
  assert.deepEqual(writes,[repo.path])
})

test('a separate worker cannot acquire the same repository lease, and closing releases it',async t=>{
  const root=await temp(t)
  const lock=require('../electron/legacy-sync.cjs')
  const run=()=>execFileSync(process.execPath,['-e',
    "require(process.argv[1]).claimSync(process.argv[2]).then(release=>{release();console.log('ok')},err=>console.log(err.message))",
    require.resolve('../electron/legacy-sync.cjs'),root],{encoding:'utf8',windowsHide:true,timeout:10000}).trim()
  const release=await lock.claimSync(root)
  try{assert.match(run(),/同步中/)}finally{release()}
  assert.equal(run(),'ok')
})

test('invalid restored intervals cannot be clamped by Node to a one millisecond timer',async()=>{
  const scheduled=[],checks=[],logs=[]
  const scheduler=require('../electron/scheduler.cjs').createScheduler({
    jobs:new Map(),save:async()=>{},sync:r=>checks.push(r.path),notify:()=>{},
    log:(_,message)=>logs.push(message),setTimer:(_,ms)=>scheduled.push(ms)
  })
  const invalid=[0,-1,1.5,undefined,'invalid',true,99999999].map((minutes,i)=>({path:String(i),minutes,enabled:true}))
  scheduler.restore([...invalid,{path:'old',minutes:'5',enabled:true}])
  assert.deepEqual(scheduled,[300000])
  assert.deepEqual(checks,['old'])
  assert.equal(logs.filter(s=>/间隔/.test(s)).length,invalid.length)
  for(const repo of invalid)await assert.rejects(scheduler.toggle(repo),/间隔/)
})

test('explicit desktop import persists immediately without scheduling or rewriting old settings', {skip:process.platform!=='win32'}, async t=>{
  const {call,dir,checks,events,legacy,timers}=await fixture(t)
  const old=await fs.readFile(legacy,'utf8')
  const rows=JSON.parse(old).repos
  assert.equal(await call('git.import',rows),1)
  assert.equal(await call('git.import',rows),0)
  const persisted=JSON.parse(await fs.readFile(path.join(dir,'settings.json')))
  assert.deepEqual(persisted.repos,[{...rows[0],enabled:false,cleanupEnabled:false}])
  assert.deepEqual(events.findLast(e=>e.name==='state').value.repos,persisted.repos)
  assert.deepEqual((await call('initial','terminal')).config.repos,persisted.repos)
  assert.equal(await fs.readFile(legacy,'utf8'),old)
  assert.equal(timers.size,0)
  assert.deepEqual(checks,[])
})
