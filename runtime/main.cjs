const {app,BrowserWindow,WebContentsView,ipcMain,nativeTheme,dialog,shell,clipboard,Tray,Menu,powerMonitor}=require('electron')
const fs=require('node:fs')
const os=require('node:os')
const path=require('node:path')
const semver=require('semver')
const {setTimeout:delay}=require('node:timers/promises')
const {autoUpdater}=require('electron-updater')
const {connect}=require('./service.cjs')
const {canAutoInstall}=require('./update-policy.cjs')
const {trayEntries}=require('./tray-status.cjs')
const {validate,readManifest,discover,download,unpack}=require('./catalog.cjs')
const pkg=require('../package.json')
const desk=pkg.name==='harness-desk'
const smoke=!app.isPackaged && process.argv.includes('--smoke')
const testHome=smoke?fs.mkdtempSync(path.join(os.tmpdir(),'hmck-test-')):null
if(smoke){
  Object.assign(process.env,{USERPROFILE:testHome,HOME:testHome,LOCALAPPDATA:testHome,APPDATA:testHome,CODEX_HOME:path.join(testHome,'.codex'),CLAUDE_CONFIG_DIR:path.join(testHome,'.claude')})
  app.setPath('appData',testHome)
  app.setPath('userData',testHome)
  app.disableHardwareAcceleration()
}
const legacyDir=path.join(app.getPath('appData'),'Branch Sync')
const legacy=path.join(legacyDir,'settings.json')
if(desk){
  fs.mkdirSync(legacyDir,{recursive:true})
  app.setPath('userData',legacyDir)
}
const config=path.join(testHome||os.homedir(),'.config','hmck')
const cache=path.join(process.env.LOCALAPPDATA||app.getPath('appData'),'hmck')
const dir=path.join(config,pkg.name)
const pluginDir=path.join(cache,pkg.name,'plugins')
const resources=app.isPackaged?process.resourcesPath:path.dirname(__dirname)
const bundled=path.join(resources,'bundled')
const worker=app.isPackaged?path.join(resources,'worker.cjs'):path.join(__dirname,'worker.cjs')
const settingsFile=path.join(dir,desk?'settings.json':'desktop.json')
const inventory=path.join(dir,'plugins.json')
const {activate}=require('./lifetime.cjs')
let scheduledId,installing=false
let win,tray,quitting=false,settings,installed,active,legacyMode,gitState={},working=''
let availableVersion=''
let update='idle',updateText='',catalog=[],builtins=[]
const live=new Map(),errors=new Map()
const pinned=new Set(['plugins','settings','discover'])

function read(file,fallback){
  try{return JSON.parse(fs.readFileSync(file,'utf8'))}
  catch(e){if(e.code==='ENOENT')return fallback;throw e}
}
function save(file,data){
  fs.mkdirSync(path.dirname(file),{recursive:true})
  fs.writeFileSync(file+'.tmp',JSON.stringify(data,null,2))
  fs.renameSync(file+'.tmp',file)
}
function jobs(){return Object.values(gitState.jobs||{})}
function busy(){return jobs().some(x=>x.busy)||[...live.values()].some(x=>x.service?.pending.size)}
const artwork=new Map()
function iconFor(id,current){
  if(!current?.version)return
  const key=id+'@'+current.version
  if(!artwork.has(key)){
    try{
      const root=locationFor(id,current)
      const {icon}=readManifest(root,id,current.version)
      if(!/\.(svg|png)$/i.test(icon))return
      const data=fs.readFileSync(path.join(root,icon))
      if(data.length<200000)artwork.set(key,'data:image/'+(icon.endsWith('.svg')?'svg+xml':'png')+';base64,'+data.toString('base64'))
    }catch{}
  }
  return artwork.get(key)
}
function snapshot(){
  return {desk,name:pkg.productName,version:pkg.version,settings,active,working,update,updateText,appNotes,availableVersion,
    running:jobs().filter(x=>x.running).length,
    tools:catalog.map(item=>{
      const current=installed[item.id]
      return {...item,art:iconFor(item.id,current),current:current?.version,enabled:!!current?.enabled,error:errors.get(item.id),
        newer:current?.version && semver.gt(item.version,current.version)}
    })}
}
function notify(){
  if(win && !win.isDestroyed()) win.webContents.send('state',snapshot())
}
function show(){win.show();win.focus()}
function refreshTray(){
  if(!tray)return
  const entries=trayEntries(gitState.repos||[],new Map(Object.entries(gitState.jobs||{})),show)
  tray.setToolTip(pkg.productName)
  tray.setContextMenu(Menu.buildFromTemplate([{label:'打开 '+pkg.productName,click:show},...entries,
    {type:'separator'},{label:'退出',click:()=>app.quit()}]))
}
function layout(){
  const [width,height]=win.getContentSize()
  const x=desk?72:0,y=desk?0:44
  for(const [id,{view}] of live){
    view.setBounds({x,y,width:Math.max(1,width-x),height:Math.max(1,height-y-26)})
    view.setVisible(active===id && !errors.has(id))
  }
}
function harden(wc){
  wc.setWindowOpenHandler(()=>({action:'deny'}))
  wc.on('will-navigate',e=>e.preventDefault())
  wc.on('will-attach-webview',e=>e.preventDefault())
  wc.session.setPermissionRequestHandler((_wc,_perm,done)=>done(false))
}
function native(manifest,action,value){
  const permission={directory:'dialogs',confirm:'dialogs',trash:'trash',copy:'copy',external:'external'}[action]
  if(!permission || !manifest.permissions.includes(permission)) throw Error('操作未授权')
  if(action==='directory')return dialog.showOpenDialog(win,value)
  if(action==='confirm')return dialog.showMessageBox(win,value)
  if(action==='trash')return shell.trashItem(value)
  if(action==='copy')return clipboard.writeText(value)
  if(action==='external' && /^https?:\/\//i.test(value))return shell.openExternal(value)
  throw Error('链接无效')
}
async function stop(id){
  const tool=live.get(id)
  if(!tool)return
  live.delete(id)
  await tool.lifetime.dispose()
  if(id===scheduledId){gitState={};refreshTray()}
}
function locationFor(id,item){
  if(!semver.valid(item.version)||semver.valid(item.version)!==item.version)throw Error('版本无效')
  return item.local?path.join(pluginDir,id,item.version):path.join(bundled,id)
}
async function start(id,item=installed[id]){
  if(live.has(id))return
  errors.delete(id)
  const root=locationFor(id,item)
  const manifest=readManifest(root,id,item.version)
  const split=manifest.contributes?.split
  const lifetime=await activate()
  const view=new WebContentsView({webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true,
    additionalArguments:split?['--desk-split='+Number(split)]:[],partition:'persist:'+id,preload:path.join(__dirname,'plugin-preload.cjs')}})
  const wc=view.webContents,tool={view,manifest,lifetime}
  harden(wc)
  view.setVisible(false)
  win.contentView.addChildView(view)
  live.set(id,tool)
  lifetime.own(()=>{
    if(!win.isDestroyed())win.contentView.removeChildView(view)
    if(!wc.isDestroyed())wc.close()
  })
  function failed(message){
    if(live.get(id)!==tool)return
    errors.set(id,message)
    stop(id).finally(notify)
  }
  const crash=()=>failed('页面意外退出')
  wc.on('render-process-gone',crash)
  lifetime.own(()=>wc.off('render-process-gone',crash))
  function event(name,value){
    if(live.get(id)!==tool)return
    if(id===scheduledId && name==='state'){gitState=value;refreshTray();notify()}
    wc.send('tool:'+name,value)
  }
  try{
    tool.service=await connect({root,manifest,dir:path.join(config,id),cache:path.join(cache,id),legacy,worker,
      native:(action,value)=>native(manifest,action,value),event,failed})
    lifetime.own(()=>tool.service.close())
    if(id===scheduledId)event('state',(await tool.service.call('initial')).state)
    if(manifest.contributes?.migrateMode && legacyMode!==null)await tool.service.call('mode',legacyMode!=='false',true)
    await wc.loadFile(path.join(root,manifest.ui))
    for(let tries=0;tries<60;tries++){
      if(await wc.executeJavaScript("!!window.desk && !!document.body.innerText.trim()"))return
      await delay(100)
    }
    throw Error('页面未能启动')
  }catch(e){await stop(id);throw e}
}
async function select(id){
  if(!pinned.has(id) && !installed[id]?.enabled)throw Error('请先启用插件')
  active=id
  if(!pinned.has(id)&&settings.lastTool!==id){
    settings.lastTool=id
    save(settingsFile,settings)
  }
  layout();notify()
  if(!pinned.has(id)){
    try{await start(id);layout();live.get(id)?.view.webContents.focus()}
    catch(e){errors.set(id,e.message)}
  }
  notify()
}
function persist(){
  if(desk)save(inventory,{installed,catalog})
}
async function manage(action,id){
  const entry=catalog.find(x=>x.id===id)
  if(!entry || !desk || pinned.has(id))throw Error('未知插件')
  const old=installed[id]
  if(live.get(id)?.service.pending.size || (id===scheduledId&&jobs().some(j=>j.busy)))throw Error('请等待操作完成')
  if(action==='disable'||action==='remove'){
    await stop(id);errors.delete(id)
    installed[id]=action==='remove'?{removed:true}:{...old,enabled:false}
    persist()
    if(action==='remove')fs.rmSync(path.join(pluginDir,id),{recursive:true,force:true})
    return
  }
  if(action==='enable'){
    await start(id)
    installed[id]={...old,enabled:true}
    persist();layout();return
  }
  if(action!=='install')throw Error('不支持的操作')
  if(old?.version&&!semver.gt(entry.version,old.version))throw Error('已是最新版')
  const builtin=builtins.find(x=>x.id===id&&x.version===entry.version)
  const next={version:entry.version,enabled:true,local:!builtin}
  const target=locationFor(id,next)
  if(!builtin){
    const bytes=smoke?require('./smoke.cjs').download(entry):await download(entry)
    const stage=target+'.partial'
    try{
      fs.rmSync(stage,{recursive:true,force:true})
      unpack(bytes,entry,stage)
      fs.rmSync(target,{recursive:true,force:true})
      fs.renameSync(stage,target)
    }finally{fs.rmSync(stage,{recursive:true,force:true})}
  }
  if(live.get(id)?.service.pending.size || (id===scheduledId&&jobs().some(j=>j.busy)))throw Error('请等待操作完成后重试')
  const loaded=live.has(id)
  await stop(id)
  if(loaded)await delay(2700)
  try{
    await start(id,next)
    installed[id]=next
    persist()
    layout()
  }catch(e){
    await stop(id)
    installed[id]=old
    if(old?.enabled){
      await delay(2700)
      try{await start(id);layout()}catch(err){errors.set(id,err.message)}
    }
    throw Error('未切换版本，已保留原配置。'+e.message)
  }
}

function setUpdate(state,text){update=state;updateText=text;notify()}
async function installUpdate(restart=true){
  if(installing||quitting)return
  if(busy()||working||update!=='ready')throw Error('任务完成后再重试')
  installing=true
  try{
    for(const {service} of live.values()){
      if(!service)continue
      const status=await service.call('$status')
      if(status.busy||status.clients>1)throw Error('另一窗口仍在使用工具，请等待任务完成并退出另一应用')
    }
    if(busy()||working)throw Error('任务完成后再重试')
    quitting=true
    await Promise.all([...live.keys()].map(stop))
    await delay(800)
    autoUpdater.quitAndInstall(true,restart)
  }catch(error){
    quitting=false
    setUpdate('ready',error.message)
    throw error
  }finally{installing=false}
}
const appRepo='git-branch-manager'
let appNotes=''
async function getNotes(info){
  const fallback=typeof info.releaseNotes==='string'?info.releaseNotes:''
  appNotes=fallback.replace(/<\/(p|li|h\d)>/gi,'\n').replace(/<[^>]*>/g,'').trim().slice(0,6000)
  try{
    const tag='v'+info.version
    const res=await fetch('https://api.github.com/repos/hongmengchen/'+appRepo+'/releases/tags/'+encodeURIComponent(tag),{signal:AbortSignal.timeout(8000)})
    if(!res.ok)return
    const release=await res.json()
    if(release.tag_name===tag && info.version===availableVersion && release.body){
      appNotes=release.body.trim().slice(0,6000)
      notify()
    }
  }catch{} // Keep the updater's feed summary when the API is offline.
}
function initUpdates(){
  autoUpdater.autoDownload=settings.updates.autoDownload
  autoUpdater.autoInstallOnAppQuit=false
  autoUpdater.on('checking-for-update',()=>{availableVersion='';setUpdate('checking','正在检查更新…')})
  autoUpdater.on('update-available',info=>{
    availableVersion=info.version
    getNotes(info)
    setUpdate(autoUpdater.autoDownload?'downloading':'available','新版本 '+info.version)
  })
  autoUpdater.on('update-not-available',()=>setUpdate('latest','已是最新版本'))
  autoUpdater.on('download-progress',info=>setUpdate('downloading','正在下载 '+Math.floor(info.percent)+'%'))
  autoUpdater.on('update-downloaded',()=>setUpdate('ready','更新已就绪'))
  autoUpdater.on('error',()=>{
    if(quitting){
      quitting=false
      select(active).catch(()=>{})
      show()
    }
    setUpdate('error','更新失败，当前版本仍可使用，请检查网络后重试')
  })
  if(!app.isPackaged)return
  const check=()=>{
    if(['idle','error','latest'].includes(update))autoUpdater.checkForUpdates().catch(()=>{})
  }
  check()
  setInterval(check,4*3600000).unref()
  setInterval(()=>{
    if(!working&&!busy()&&canAutoInstall({platform:process.platform,packaged:true,downloaded:update==='ready',
      enabled:settings.updates.autoInstall,windowVisible:win.isVisible(),idleSeconds:powerMonitor.getSystemIdleTime(),
      jobs:jobs(),settingsWriting:0,quitting}))installUpdate().catch(()=>{})
  },60000).unref()
}
async function host(action,id,value){
  if(action==='state')return snapshot()
  if(action==='release'){
    const target=id===appRepo?availableVersion:null
    if(!target||value!==target)throw Error('版本已变化，请重新检查')
    return shell.openExternal('https://github.com/hongmengchen/'+id+'/releases/tag/v'+encodeURIComponent(target))
  }
  if(working||installing||quitting)throw Error('请等待当前操作完成')
  if(action==='update'){
    if(!app.isPackaged)throw Error('安装版支持应用内更新')
    if(update==='ready')await installUpdate()
    else if(update==='available')await autoUpdater.downloadUpdate()
    else await autoUpdater.checkForUpdates()
    return
  }
  working=action;notify()
  try{
    if(action==='select')await select(id)
    else if(action==='setting'){
      if(id==='theme'&&['system','dark','light'].includes(value))settings.theme=nativeTheme.themeSource=value
      if(['autoDownload','autoInstall','onExit'].includes(id)&&typeof value==='boolean')settings.updates[id]=value
      autoUpdater.autoDownload=settings.updates.autoDownload
      save(settingsFile,settings)
    }else if(action==='discover'&&desk){
      const incoming=await discover()
      catalog=merge(catalog,incoming)
      persist()
    }else await manage(action,id)
  }finally{working='';notify()}
}
function merge(base,extra){
  const rows=new Map(base.map(x=>[x.id,x]))
  for(const item of validate(extra)){
    if(!pinned.has(item.id)&&(!rows.has(item.id)||semver.gte(item.version,rows.get(item.id).version)))rows.set(item.id,item)
  }
  return [...rows.values()]
}
async function init(){
  if(smoke)require('./smoke.cjs').seed(legacy)
  const old=desk&&!fs.existsSync(settingsFile)?read(legacy,{}):{}
  settings=read(settingsFile,{theme:'system',updates:{autoDownload:old.updates?.autoDownload!==false,autoInstall:old.updates?.autoInstall===true}})
  save(settingsFile,settings)
  nativeTheme.themeSource=settings.theme
  builtins=desk?validate(require('../plugins/index.json')).filter(x=>x.builtin):[read(path.join(bundled,pkg.name,'plugin.json'))]
  scheduledId=builtins.find(x=>x.contributes?.schedule)?.id
  const local=desk?read(inventory,{}):{}
  catalog=desk?merge(require('../plugins/index.json'),local.catalog||[]):builtins
  installed=local.installed||{}
  for(const item of builtins){
    const prev=installed[item.id]
    if(!prev || (!prev.removed&&(!prev.local||semver.gte(item.version,prev.version))))installed[item.id]={version:item.version,enabled:prev?.enabled??true}
  }
  persist()
  Menu.setApplicationMenu(null)
  win=new BrowserWindow({width:1240,height:812,minWidth:desk?970:880,minHeight:620,title:pkg.productName,
    show:false,icon:path.join(__dirname,'../assets/icon.png'),
    webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,preload:path.join(__dirname,'preload.cjs')}})
  harden(win.webContents)
  ipcMain.handle('host',(e,...args)=>{
    if(e.sender!==win.webContents||e.senderFrame!==e.sender.mainFrame)throw Error('无效窗口')
    return host(...args)
  })
  ipcMain.handle('plugin',(e,method,...args)=>{
    const tool=[...live.values()].find(x=>x.view.webContents===e.sender)
    if(quitting||installing)throw Error('正在更新')
    if(!tool)return // A renderer may send its final request while being detached.
    if(e.senderFrame!==e.sender.mainFrame||!tool.manifest.methods.includes(method))throw Error('未授权的方法')
    return tool.service.call(method,...args)
  })
  win.on('resize',layout)
  win.on('close',e=>{
    if(quitting)return
    e.preventDefault()
    if(tray)win.hide()
    else app.quit()
  })
  if(!smoke && (desk||pkg.name===scheduledId)){
    tray=new Tray(path.join(__dirname,'../assets/icon.ico'))
    tray.on('click',show)
    refreshTray()
  }
  await win.loadFile(path.join(__dirname,'../shell/index.html'))
  legacyMode=desk?await win.webContents.executeJavaScript("localStorage.getItem('harnessDesk.finalMessages')"):null
  if(!smoke)show()
  if(scheduledId&&installed[scheduledId]?.enabled){
    try{await start(scheduledId)}catch(e){errors.set(scheduledId,e.message)}
  }
  await host('select',installed[settings.lastTool]?.enabled?settings.lastTool:catalog.find(x=>installed[x.id]?.enabled)?.id||'plugins')
  initUpdates()
  if(smoke){
    await require('./smoke.cjs').run({win,live,host,catalog,desk,dir,config,legacy,select,installed})
    app.exit(0)
  }
}
if(!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance',()=>{if(win)show()})
  app.on('before-quit',e=>{
    if(!quitting && update==='ready' && settings.updates.onExit!==false && !working && !busy()){
      e.preventDefault()
      installUpdate(false).catch(()=>{
        // Leave the shared worker alive. The other client still owns it.
        quitting=true
        app.quit()
      })
      return
    }
    if(!quitting && busy() && jobs().some(x=>x.busy)){
      e.preventDefault()
      dialog.showMessageBox(win,{message:'Git 任务进行中，请在操作完成后退出。'})
      return
    }
    quitting=true
    for(const id of live.keys())stop(id).catch(()=>{})
  })
  app.on('window-all-closed',()=>app.quit())
  app.whenReady().then(init).catch(e=>{
    console.error(e)
    if(!smoke)dialog.showErrorBox(pkg.productName,e.message)
    app.exit(1)
  })
}
