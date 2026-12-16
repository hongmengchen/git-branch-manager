const test=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os')
const {execFileSync}=require('node:child_process')
const {setTimeout:delay}=require('node:timers/promises')
const {scanCleanup,removeCandidate,diagnostic}=require('./cleanup.cjs')
const {createTasks}=require('./cleanup-tasks.cjs')
const cli=require('../cli.cjs')

async function fixture(t) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'review-test-'))
  t.after(async()=>{if(path.dirname(root)===os.tmpdir() && path.basename(root).startsWith('review-test-')) await fs.rm(root,{recursive:true,force:true,maxRetries:4})})
  const remote=path.join(root,'origin.git'),repo=path.join(root,'my project'),wt=path.join(root,'linked tree')
  const run=(...args)=>execFileSync('git',args,{windowsHide:true,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()
  const git=(...args)=>run('-C',repo,...args)
  run('init','--bare','--initial-branch=main',remote)
  run('clone',remote,repo)
  git('config','user.email','tests@example.org')
  git('config','user.name','Test')
  await fs.writeFile(path.join(repo,'.gitignore'),'ignored\n')
  git('add','.');git('commit','-m','initial');git('push','-u','origin','main')
  return {root,remote,repo,wt,git,run}
}

test('ranking shares comparisons, treats squash as a hint and protects linked checkout',async t=>{
  const {repo,wt,git}=await fixture(t)
  git('branch','gone');git('push','-u','origin','gone');git('push','origin',':gone')
  for(let i=0;i<12;i++)git('branch','duplicate-'+i)
  git('switch','-c','squashed')
  await fs.writeFile(path.join(repo,'src'),'change')
  git('add','src');git('commit','-m','first')
  git('switch','main');git('merge','--squash','squashed');git('commit','-m','combined')
  git('push','origin','main')
  git('worktree','add','--detach',wt,'HEAD')
  const before=git('show-ref'),commands=[]
  const scan=await scanCleanup(repo,'main',{report:s=>{if(!s.ended)commands.push(s.command)}})
  assert.equal(scan.candidates[0].name,'gone')
  assert.equal(scan.candidates.length,14)
  assert.equal(commands.filter(c=>c.includes('rev-list')).length,3)
  assert.match(scan.review.find(c=>c.name==='squashed').reason,/快照/)
  const detached=scan.candidates.find(c=>c.detached)
  assert(detached)
  await assert.rejects(removeCandidate(wt,'main',detached),/变化/)
  const call=async (method,arg)=>{assert.equal(method,'cleanup-review');assert.equal(arg,repo);return scan}
  const report=await cli.query(call,'review',{project:repo,limit:'3'})
  assert.equal(report.readOnly,true)
  assert.equal(report.reports[0].items.length,3)
  assert.equal(report.reports[0].more,true)
  assert(!JSON.stringify(report).includes('fingerprint'))
  const entry=await cli.query(call,'review',{project:repo,id:'branch:main'})
  assert.equal(entry.reports[0].items[0].kind,'blocked')
  assert.equal(before,git('show-ref'))
  t.diagnostic('14 candidates, 3 unique comparisons, top 3 JSON '+Buffer.byteLength(JSON.stringify(report))+' bytes')
  await removeCandidate(repo,'main',detached)
  await assert.rejects(fs.stat(wt),{code:'ENOENT'})
})

test('server denyDeletes refusal survives restart, local branch preserved; default keeps remote',async t=>{
  const {root,repo,remote,git,run}=await fixture(t)
  git('branch','stable');git('push','origin','stable')
  run('-C',remote,'config','receive.denyDeletes','true')
  const scan=await scanCleanup(repo,'main')
  const events=[]
  const tasks=await createTasks(root,s=>events.push(s[0]?.current))
  const result=await tasks.run({path:repo,branch:'main'},scan.candidates,true)
  assert.equal(result.failed,1);assert.equal(result.processed,1)
  assert(events.some(s=>s?.cwd===repo&&s.command.includes('--force-with-lease')))
  const previous=await createTasks(root,()=>{})
  const item=previous.get(result.id).items[0]
  assert.equal(item.failure.code,'policy',item.failure.output)
  assert.match(item.failure.output,/remote rejected/)
  assert.match(item.failure.output,/refs\/heads\/stable/)
  assert.equal(git('rev-parse','stable'),git('rev-parse','main'))
  await removeCandidate(repo,'main',scan.candidates[0])
  assert.throws(()=>git('rev-parse','--verify','refs/heads/stable'))
  assert.match(git('ls-remote','origin','refs/heads/stable'),/stable/)
})

test('new ignored files during push stop local cleanup even after remote success',async t=>{
  const {root,repo,git,wt}=await fixture(t)
  git('worktree','add','-b','topic',wt)
  git('push','origin','topic')
  const {candidates}=await scanCleanup(repo,'main')
  const tasks=await createTasks(root,()=>{},(dir,branch,candidate,options)=>
    removeCandidate(dir,branch,candidate,{...options,report(step){
      options.report(step)
      if(step.exit===0 && step.command.includes(' push '))require('node:fs').writeFileSync(path.join(wt,'ignored'),'keep')
    }}))
  const result=await tasks.run({path:repo,branch:'main'},candidates,true)
  const item=tasks.get(result.id).items[0]
  assert.equal(item.failure.code,'changed')
  assert.deepEqual(item.completed,['删除远端 origin/topic'])
  assert.equal(await fs.readFile(path.join(wt,'ignored'),'utf8'),'keep')
  assert.equal(git('ls-remote','origin','refs/heads/topic'),'')
})

test('partial completion and interrupted sessions are never replayed',async t=>{
  const {root,repo}=await fixture(t)
  const tasks=await createTasks(root,()=>{},async()=>{throw Object.assign(Error('工作树状态已变化'),{completed:['删除远端 origin/topic']})})
  const result=await tasks.run({path:repo,branch:'main'},[{name:'topic'}],true)
  const item=tasks.get(result.id).items[0]
  assert.equal(item.failure.code,'changed')
  assert.deepEqual(item.completed,['删除远端 origin/topic'])
  await fs.writeFile(path.join(root,'cleanup-tasks.json'),JSON.stringify([{id:'one',items:[{status:'running'}]}]))
  const restored=await createTasks(root,()=>{})
  assert.equal(restored.get('one').items[0].status,'interrupted')
})

test('no guessing from a push footer; remote URLs are redacted',()=>{
  const failure=diagnostic({stderr:"error: failed to push some refs to 'git.example.test:team/repo.git'"})
  assert.equal(failure.code,'unknown')
  assert(!failure.output.includes('example'))
})

test('manual scan independent of scheduling, stale and cancelled approvals do not start a job',async t=>{
  const {root,repo,git}=await fixture(t)
  git('branch','safe')
  const handlers={}
  await fs.writeFile(path.join(root,'settings.json'),JSON.stringify({repos:[{path:repo,branch:'main',minutes:15,enabled:false,cleanupEnabled:false}]}))
  const busy=await require('./backend.cjs').start({dir:root,cache:root,handle:(k,f)=>handlers[k]=f,emit:()=>{}})
  const {state}=await handlers.initial(null,'terminal')
  const idle=async()=>{for(let i=0;i<300&&busy();i++)await delay(50);assert(!busy())}
  await handlers['cleanup-refresh'](null,repo)
  await idle()
  const {scanId}=state.jobs[repo].cleanup
  assert(scanId)
  const approve=handlers['cleanup-confirm']
  await assert.rejects(approve(null,repo,['branch:safe'],'stale'),/更新/)
  assert.equal(await approve(async()=>({response:0}),repo,['branch:safe'],scanId),false)
  assert.equal(state.tasks.length,0)
  const id=await approve(async(_,opts)=>{assert.equal(opts.defaultId,0);return {response:1}},repo,['branch:safe'],scanId)
  await idle()
  assert.equal(state.tasks[0].id,id)
  assert.equal(state.tasks[0].done,1)
  assert.equal(state.tasks[0].remote,false)
  assert.throws(()=>git('rev-parse','--verify','refs/heads/safe'))
})

test('linked review locks temporary repo, protects edits, limits remote selection and consumes token', async t=>{
 const {root,repo,wt,git,remote,run}=await fixture(t)
 const methods={}
 await require('./backend.cjs').start({handle:(k,v)=>methods[k]=v,emit:()=>{},dir:path.join(root,'cfg'),cache:path.join(root,'cache'),legacy:path.join(root,'missing')})
 git('worktree','add','-b','completed',wt,'main')
 git('push','origin','completed')
 const extra=path.join(root,'mirror.git')
 run('clone','--bare',remote,extra)
 git('remote','add','mirror',extra)
 const prepare=()=>methods['git.cleanup.preview'](null,wt)
 const entry=await prepare()
 const execute=(p,callback)=>methods['git.cleanup.execute'](callback,p.token,['origin'])
 await fs.writeFile(path.join(wt,'ignored'),'secret')
 await assert.rejects(execute(entry,async()=>({response:1})),/忽略/)
 await fs.unlink(path.join(wt,'ignored'))
 const next=await prepare()
 const steps=[]
 const result=await execute(next,async(action)=>{steps.push(action);return action==='confirm'?{response:1}:true})
 assert.deepEqual(steps,['confirm','confirm','linked-archive','linked-check'])
 assert.equal(result.done,1)
 assert.equal(git('ls-remote','origin','refs/heads/completed'),'')
 assert.match(git('ls-remote','mirror','refs/heads/completed'),/completed/)
 assert.equal(git('branch','--list','completed'),'')
 await assert.rejects(execute(next),/范围/)
 assert.deepEqual(JSON.parse(await fs.readFile(path.join(root,'cfg','settings.json'))).repos,[])
})

test('classifies local husky pre-push, upgrades saved failures and copies only sanitized evidence',async t=>{
 const cache=await fs.mkdtemp(path.join(os.tmpdir(),'cleanup-diagnostic-'))
 t.after(()=>fs.rm(cache,{recursive:true,force:true}))
 const stderr="info: glab not found --token secret-value\nerror TS2305: missing export\nerror TS7006: parameter\nhusky - pre-push script failed (code 2)\nerror: failed to push some refs to 'ssh://user:pass@git.invalid/team/demo.git'"
 const failure=diagnostic({stderr,code:1})
 assert.equal(failure.code,'local-pre-push')
 assert.match(failure.hint,/退出码 2.*TS2305.*TS7006/)
 assert.equal(diagnostic({stderr:'remote: husky - pre-push script failed (code 2)\n! [remote rejected] (pre-receive hook declined)'}).code,'hook')
 assert.equal(diagnostic({stderr:'info: glab not found\nerror: failed to push some refs'}).code,'unknown')
 const task={id:'example',started:123,repo:'project',ended:456,items:[{name:'topic',status:'failed',failure:{code:'unknown',output:stderr,exit:1},
   steps:[{cwd:'project',command:'git push origin :topic'}]}]}
 await fs.writeFile(path.join(cache,'cleanup-tasks.json'),JSON.stringify([task]))
 const prior=(await createTasks(cache,()=>{})).get('example')
 assert.equal(prior.items[0].failure.code,'local-pre-push')
 const {failureLog}=require('./cleanup.cjs')
 const log=failureLog(prior,0)
 assert.match(log,/git push origin :topic/)
 assert.match(log,/TS7006/)
 assert.doesNotMatch(log,/secret-value|git.invalid|user:pass/)
 assert.throws(()=>failureLog(prior,2))
})

test('local pre-push typecheck stops deletion before either ref changes',async t=>{
  const {root,repo,git}=await fixture(t)
  git('branch','topic')
  git('push','origin','topic')
  const hooks=path.join(root,'hooks')
  await fs.mkdir(hooks)
  await fs.writeFile(path.join(hooks,'pre-push'),[
    '#!/bin/sh','echo "error TS2305: missing export" >&2',
    'echo "husky - pre-push script failed (code 2)" >&2','exit 2',''
  ].join('\n'),{mode:0o755})
  git('config','core.hooksPath',hooks)
  const {candidates}=await scanCleanup(repo,'main')
  const tasks=await createTasks(root,()=>{})
  const result=await tasks.run({path:repo,branch:'main'},candidates,true)
  const item=tasks.get(result.id).items[0]
  assert.equal(item.failure.code,'local-pre-push',item.failure.output)
  assert.match(item.failure.hint,/TS2305/)
  assert.equal(git('rev-parse','topic'),git('rev-parse','main'))
  assert.match(git('ls-remote','origin','refs/heads/topic'),/topic/)
})
