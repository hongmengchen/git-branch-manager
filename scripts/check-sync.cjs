// Run against a disposable local origin and clone only.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const {execFileSync} = require('node:child_process')
const {setTimeout:delay} = require('node:timers/promises')
const {assertNoLegacySync} = require('../electron/legacy-sync.cjs')

async function run(){
  if(process.argv[2]==='legacy'){
    await assert.rejects(assertNoLegacySync(),/请先退出旧版/)
    console.log('Legacy Desk detected')
    return
  }
  await assertNoLegacySync()
  if(process.argv[2]==='idle')return
  const root=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'sync-probe-'))
  const source=path.join(root,'origin'),client=path.join(root,'client')
  function git(...args){
    return execFileSync('git',args,{cwd:root,encoding:'utf8',windowsHide:true}).trim()
  }
  const commit=()=>git('-C',source,'-c','user.name=Test','-c','user.email=test@example.com','commit','--allow-empty','-m','update')
  const methods = new Map()
  let state
  try {
    git('init','-b','main',source)
    commit()
    git('clone',source,client)
    fs.writeFileSync(path.join(root,'settings.json'),JSON.stringify({repos:[{path:client,branch:'main',minutes:1,enabled:false}]}))
    const busy=await require('../electron/backend.cjs').start({
      handle:(key,fn)=>methods.set(key,fn),emit:(name,value)=>{if(name==='state')state=value},
      dir:root,cache:root,legacy:path.join(root,'legacy.json')
    })
    const invoke=key=>methods.get(key)(null,client)
    for(const action of ['sync','toggle']){
      commit()
      await invoke(action)
      for(let i=0;busy()&&i<300;i++)await delay(100)
      assert.ok(!busy())
      const result=state.jobs[client]
      assert.equal(result.running,action==='toggle')
      console.log(action,result.syncResult.message)
      assert.equal(git('-C',client,'rev-parse','HEAD'),git('-C',source,'rev-parse','HEAD'))
    }
    await invoke('toggle')
    assert.equal(state.jobs[client].running,false)
  } finally {
    fs.rmSync(root,{recursive:true,force:true,maxRetries:5})
  }
}
run().then(()=>process.exit(0),err=>{console.error(err);process.exit(1)})
