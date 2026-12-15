const assert=require('node:assert/strict')
const fs=require('node:fs')
const path=require('node:path')
const {setTimeout:delay}=require('node:timers/promises')

exports.seed=legacy=>{
  fs.mkdirSync(path.dirname(legacy),{recursive:true})
  fs.writeFileSync(legacy,JSON.stringify({repos:[],updates:{autoDownload:false,autoInstall:true}}))
}
exports.run=async({win,live,host,catalog,desk,dir,config,legacy,installed})=>{
  const state=()=>host('state')
  if(desk){
    assert.equal((await state()).settings.updates.autoDownload,false)
    assert.ok(catalog.filter(x=>x.builtin).every(x=>installed[x.id]?.enabled))
  }
  for(const {id} of catalog.filter(x=>installed[x.id]?.enabled)){
    await host('select',id)
    const t=live.get(id)
    assert.ok(t,(await state()).tools.find(x=>x.id===id).error||id)
    const wc=t.view.webContents
    assert.equal(await wc.executeJavaScript('typeof require'),'undefined')
    const text=await wc.executeJavaScript('document.body.innerText')
    console.log(id,text.slice(0,70))
    if(t.manifest.contributes?.schedule){
      assert.ok(fs.existsSync(path.join(config,id,'settings.json')))
      assert.equal((await t.service.call('initial')).config.repos.length,0)
      assert.match(text,/同步/)
    }
    if(t.manifest.contributes?.migrateMode){
      assert.match(text,/本机会话/)
      await t.service.call('mode',false)
      assert.equal(await t.service.call('mode'),false)
      await t.service.call('harness-recent')
    }
    if(t.manifest.methods.includes('GetStats')){
      await t.service.call('Scan','','')
      assert.equal((await t.service.call('GetStats',{})).Total,0)
      assert.match(text,/排行/)
    }
    await host('select','settings')
    for(const theme of ['dark','light','system'])await host('setting','theme',theme)
    win.setSize(980,650)
    await host('select',id)
    assert.equal(live.get(id).view.webContents,wc)
    assert.ok(t.view.getBounds().width>=880)
    if(desk){
      await host('select','plugins')
      for(let i=0;live.get(id)?.service.pending.size && i<150;i++)await delay(100)
      await host('disable',id)
      assert.equal(live.has(id),false)
      await host('enable',id)
      for(let i=0;live.get(id)?.service.pending.size && i<150;i++)await delay(100)
      await host('remove',id)
      assert.equal(live.has(id),false)
      await host('install',id)
      assert.ok(live.get(id))
    }
  }
  if(desk){
    // Exercise the real update transaction using a local protocol fixture.
    const entry={id:'sample-tool',name:'Example',version:'1.0.0'}
    catalog.push(entry)
    const Zip=require('adm-zip')
    function release(version,valid){
      entry.version=version
      const z=new Zip()
      const m={...entry,engines:{harnessDesk:'^1'},methods:['version'],permissions:[],
        backend:'index.cjs',ui:'index.html',icon:'icon.svg'}
      z.addFile('plugin.json',Buffer.from(JSON.stringify(m)))
      z.addFile('index.html',Buffer.from('<body>test</body>'))
      z.addFile('icon.svg',Buffer.from('<svg/>'))
      z.addFile('index.cjs',Buffer.from(valid?
        "exports.start=async({handle})=>{handle('version',()=>require('./plugin.json').version)}":
        "exports.start=async()=>{throw Error('startup failed')}"))
      const bytes=z.toBuffer()
      entry.sha256=require('node:crypto').createHash('sha256').update(bytes).digest('hex')
      exports.download=()=>bytes
    }
    release('1.0.0',true)
    await host('install',entry.id)
    release('1.1.0',true)
    await host('install',entry.id)
    assert.equal(await live.get(entry.id).service.call('version'),'1.1.0')
    release('1.2.0',false)
    await assert.rejects(host('install',entry.id),/未切换版本/)
    assert.equal(await live.get(entry.id).service.call('version'),'1.1.0')
    assert.equal(installed[entry.id].version,'1.1.0')
    console.log('Plugin update and recovery passed')
  }
  await delay(200)
  console.log('Smoke checks passed')
}
