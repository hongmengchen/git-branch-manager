// Runs only in a disposable GitHub Windows VM, using a dedicated loopback update feed.
const fs = require('node:fs')
const path = require('node:path')
const {execFileSync} = require('node:child_process')
const {setTimeout: delay} = require('node:timers/promises')
const assert = require('node:assert/strict')
const pkg = require('../package.json')
if (process.env.GITHUB_ACTIONS !== 'true' || process.platform !== 'win32') throw Error('CI only')
const {_electron} = require('playwright-core')
const exe = process.argv[2]
const resources = path.join(path.dirname(exe),'resources')
const feed = require('node:http').createServer((req, res) => {
  const name=path.basename(decodeURIComponent(new URL(req.url,'http://localhost').pathname))
  const file=path.resolve('release',name)
  if(!/^[\w.-]+$/.test(name)||!fs.existsSync(file)||!fs.statSync(file).isFile()){
    res.writeHead(404);res.end();return
  }
  res.writeHead(200,{'Content-Length':fs.statSync(file).size})
  fs.createReadStream(file).pipe(res)
})

async function run(){
  await new Promise(resolve=>feed.listen(0,'127.0.0.1',resolve))
  fs.writeFileSync(path.join(resources,'app-update.yml'),
    'provider: generic\nurl: http://127.0.0.1:'+feed.address().port+'/\nupdaterCacheDirName: ci-'+pkg.name+'\n')
  const app=await _electron.launch({executablePath:exe,timeout:45000})
  const window=await app.firstWindow()
  const version=await app.evaluate(({app})=>app.getVersion())
  assert.equal(version,'1.0.0')
  await window.waitForFunction(async()=>!(await window.host.invoke('state')).working)
  await window.evaluate(()=>window.host.invoke('select','settings'))
  const install=window.getByRole('button',{name:'重启并安装'})
  await window.waitForFunction(async()=>['ready','available','downloading','error'].includes((await window.host.invoke('state')).update),null,{timeout:60000})
  const state = await window.evaluate(()=>window.host.invoke('state'))
  console.log('Baseline status',state.update)
  if(state.update==='available')await window.getByRole('button',{name:'下载更新'}).click()
  await install.waitFor({timeout:90000})
  console.log('Downloaded installer via installed app',version)
  const closed=app.waitForEvent('close',{timeout:60000})
  await install.click().catch(error=>{if(!app.process().exitCode && app.process().exitCode!==0)throw error})
  await closed
  for(let i=0;i<100;i++){
    await delay(1000)
    try{
      const check=execFileSync('powershell.exe',['-NoProfile','-Command',
        "$v=(Get-Item -LiteralPath $env:APP_EXE).VersionInfo.ProductVersion; if ((Get-Process -Name $env:APP_NAME -ErrorAction SilentlyContinue | Where-Object Path -eq $env:APP_EXE)) { $v }"],
        {encoding:'utf8',env:{...process.env,APP_EXE:exe,APP_NAME:pkg.productName}}).trim()
      if(check.startsWith(pkg.version)){
        console.log('Silent restart verified:',check)
        return
      }
    }catch{}
  }
  throw Error('Installed version did not restart')
}
run().then(()=>process.exit(0),err=>{console.error(err);process.exit(1)})
