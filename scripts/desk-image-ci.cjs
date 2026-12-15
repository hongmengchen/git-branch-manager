// Exercise the released Windows executable without starting the old scheduler.
const {spawn,execFileSync} = require('node:child_process')
const {once} = require('node:events')
const {join} = require('node:path')
if (process.env.GITHUB_ACTIONS !== 'true' || process.platform !== 'win32') throw Error('Windows CI only')
const verify = mode => execFileSync(process.execPath,[join(__dirname,'check-sync.cjs'),mode],
  {stdio:'inherit',windowsHide:true,timeout:80000})
async function run(){
  verify('idle')
  const child=spawn(process.env.DESK_IMAGE,['-e',"process.stdin.resume();process.stdin.on('end',()=>process.exit());console.log('ready')"],{
    windowsHide:true,env:{...process.env,ELECTRON_RUN_AS_NODE:'1'}
  })
  const closed=once(child,'exit')
  try {
    const started=await Promise.race([once(child.stdout,'data'),closed])
    if(String(started[0]).trim()!=='ready')throw Error('Desk image did not start')
    console.log('Testing',process.env.DESK_IMAGE)
    verify(process.env.DESK_GENERATION)
  }finally{
    child.stdin.end()
    await closed
  }
  verify('idle')
}
run().catch(err=>{console.error(err);process.exitCode=1})
