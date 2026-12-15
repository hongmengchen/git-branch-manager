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
    assert.equal(catalog.filter(x=>installed[x.id]?.enabled).length,3)
  }
  for(const {id} of catalog.filter(x=>installed[x.id]?.enabled)){
    await host('select',id)
    const t=live.get(id)
    assert.ok(t,(await state()).tools.find(x=>x.id===id).error||id)
    const wc=t.view.webContents
    assert.equal(await wc.executeJavaScript('typeof require'),'undefined')
    const text=await wc.executeJavaScript('document.body.innerText')
    console.log(id,text.slice(0,70))
    if(id==='git-branch-manager'){
      assert.ok(fs.existsSync(path.join(config,id,'settings.json')))
      assert.equal((await t.service.call('initial')).config.repos.length,0)
      assert.match(text,/同步/)
    }
    if(id==='harness-sessions'){
      assert.match(text,/本机会话/)
      await t.service.call('mode',false)
      assert.equal(await t.service.call('mode'),false)
      await t.service.call('harness-recent')
    }
    if(id==='skill-stats'){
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
      await host('disable',id)
      assert.equal(live.has(id),false)
      await host('enable',id)
      await host('remove',id)
      assert.equal(live.has(id),false)
      await host('install',id)
      assert.ok(live.get(id))
    }
  }
  await delay(200)
  console.log('Smoke checks passed')
}
