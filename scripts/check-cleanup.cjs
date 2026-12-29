const {app,BrowserWindow,ipcMain,nativeTheme}=require('electron')
const assert=require('node:assert/strict')
const fs=require('node:fs'),path=require('node:path'),os=require('node:os')
const {setTimeout:delay}=require('node:timers/promises')
const profile=fs.mkdtempSync(path.join(os.tmpdir(),'branch-ui-'))
app.setPath('userData',profile)
app.disableHardwareAcceleration()
const folder='C:\\demo\\design-system'
const repo={path:folder,branch:'main',minutes:15,cleanupEnabled:true}
const candidates=['fix/sidebar-spacing','feat/navigation','refactor/preview','release/2025'].map((name,i)=>({
  name,id:'branch:'+name,local:i===3?null:{worktree:i===1?'C:\\demo\\worktrees\\navigation':'',deletion:{status:'safe',reason:'已核实'}},remotes:i?[{remote:'origin'}]:[],
  recommendation:{behind:36-i*7,reasons:i?['已合并',...(i===1?['工作树干净']:[])]:['已合并','上游已删除','仅本地']}
}))
const cleanup={base:'origin/main',candidates,scanId:'scan1',scannedAt:Date.now(),review:[{name:'squash',reason:'与主线近期快照一致'}],blocked:[{name:'main',reason:'默认分支'}]}
const ref={type:'local',ref:'main',current:true,comparison:{ahead:0,behind:0}}
const branches=['main',...candidates.map(c=>c.name)].map((name,i)=>({name,local:{...ref,ref:name,current:i===0,worktree:i===1?candidates[1].local.worktree:folder},remotes:[]}))
const current={name:candidates[1].name,label:'移除工作树',worktree:candidates[1].local.worktree,cwd:folder,command:'git -C "C:/demo/design-system" worktree remove -- "C:/demo/worktrees/navigation"',started:Date.now()}
const task={id:'job',repo:folder,started:Date.now(),total:2,processed:1,done:1,failed:0,current}
const items=[{name:candidates[0].name,status:'done',steps:[]},{name:current.name,status:'running',steps:[current]}]
let confirmed,copied,retried,openedRequest,openedProject,batchPlanArgs,batchExecuteArgs,copiedReport
ipcMain.handle('plugin',(event,method,...args)=>{
 if(method==='review-requests')return [{name:'origin',host:'github.com',project:'example/demo',provider:'github',items:[{id:7,title:'Review feature',state:'open',author:'alice',source:'feature',target:'main'},{id:8,title:'Merged change',state:'merged',author:'bob',source:'fix',target:'main'}]},{name:'mirror',items:[],error:'认证失败或权限不足'}]
 if(method==='open-project'){openedProject=args;return}
 if(method==='open-review-request'){openedRequest=args;return}
 if(method==='cleanup-refresh'){retried=args;return}
 if(method==='changes')return []
 if(method==='initial')return {config:{repos:[repo]},state:{jobs:{[folder]:{cleanup}},history:[],tasks:[]}}
 if(method==='inspect')return {branches:['main']}
 if(method==='branches')return {updatedAt:Date.now(),data:{base:'main',baseExists:true,baseOptions:['main'],branches}}
 if(method==='cleanup-confirm'){
   confirmed=args
   event.sender.send('tool:cleanup-progress',{items:[task]})
   return task.id
 }
 if(method==='cleanup-copy'){copied=args;return}
 if(method==='cleanup-plan-v2'){
   batchPlanArgs=args
   return {scope:args[2],discovery:{truncated:false,errors:[]},independentClones:[{remote:'example/demo',reason:'尚需比较',paths:[folder,'C:\\demo\\copy'],comparisons:[{path:folder,checkoutType:'independent-clone',changedRefs:[],stash:{count:0},hooks:{status:'known',files:[]},config:{status:'known',keys:[]},worktreeCount:1,worktrees:[]}]}],
     projects:[{path:folder,status:'known',defaultBranch:'main',baseOid:'abc123',remoteChecks:[],pullRequests:{status:'known',items:[]},worktrees:[{path:folder,main:true,branch:'main',oid:'abc123',merge:'merged',locked:false,activity:'unknown',modified:0,untracked:0,ignored:1,files:{ignored:[{path:'archive.bin',kind:'unidentified'}]},activityEvidence:{checkedAt:new Date().toISOString(),scope:'无记录不代表闲置',sources:[{source:'codex-index',status:'known',sessions:[{id:'session-fixture',updatedAt:1000}]}]}}]}],
     candidates:[{id:'one',project:folder,name:'merged',scope:args[2],referenceOid:'abc123',baseOid:'abc123',recommendation:'已合并',blockers:[],risk:[],riskDetails:[{code:'ahead-of-upstream',status:'contained',count:1,commits:[{oid:'1234567890123456',subject:'已合入提交',includedInDefault:true}]}],steps:[{kind:'local'},{kind:'remote',remote:'origin'}]},{id:'two',project:folder,name:'busy',scope:args[2],referenceOid:'def456',baseOid:'abc123',recommendation:'占用',blockers:['工作树占用'],risk:[],steps:[{kind:'local'}]}]}
 }
 if(method==='cleanup-execute-v2'){
   batchExecuteArgs=args
   event.sender.send('tool:cleanup-progress',{items:[{id:'batch',repo:'跨仓库清理',started:Date.now(),ended:Date.now(),total:1,processed:1,done:1,failed:0,skipped:0,remote:true}]})
   return {taskId:'batch'}
 }
 if(method==='cleanup-report-copy'){copiedReport=args;return}
 if(method==='cleanup-log')return {...task,items}
 return null
})
app.whenReady().then(async()=>{
 nativeTheme.themeSource='dark'
 const win=new BrowserWindow({width:1200,height:760,show:false,webPreferences:{offscreen:true,backgroundThrottling:false,preload:path.resolve(__dirname,'../runtime/plugin-preload.cjs'),additionalArguments:['--desk-split=235']}})
 const wc=win.webContents,js=code=>wc.executeJavaScript(code)
 wc.on('console-message',e=>console.error(e.message))
 const wait=async query=>{for(let i=0;i<100;i++){if(await js(query))return;await delay(50)}throw Error(query+' '+await js('document.body.innerText.slice(0,300)'))}
 const find=selector=>'document.querySelector('+JSON.stringify(selector)+')'
 async function click(selector){await wait(find(selector)+' && !'+find(selector)+'.disabled');await js(find(selector)+'.click()');await delay(65)}
 async function preview(tag){
  if(!process.env.BRANCH_PREVIEW)return
  await delay(260)
  fs.writeFileSync(process.env.BRANCH_PREVIEW.replace('.png',tag+'.png'),(await wc.capturePage()).resize({width:1000}).toPNG())
 }
 await win.loadFile(path.resolve(__dirname,'../bundled/git-branch-manager/dist/index.html'))
 await click('header .open-project summary')
 await click('header .open-project button:nth-child(2)')
 assert.deepEqual(openedProject,[folder,folder,'terminal'])
 await click('.page-nav button:nth-child(3)')
 await wait("document.querySelector('.request-panel')?.innerText.includes('Review feature')")
 assert(await js("document.querySelector('.request-panel').innerText.includes('认证失败')"))
 assert(!await js("document.querySelector('.request-panel').innerText.includes('Merged change')"))
 await click('.request-link')
 assert.deepEqual(openedRequest,[folder,'origin',7])
 await js("document.querySelector('#request-state').value='all';document.querySelector('#request-state').dispatchEvent(new Event('change',{bubbles:true}))")
 await wait("document.querySelector('.request-panel')?.innerText.includes('Merged change')")
 await click('.page-nav button:nth-child(2)')
 await click('.branches-heading-actions button:first-child')
 await wait("!!document.querySelector('[aria-label=\"跨仓库清理审查\"]')")
 await js("(()=>{const s=document.querySelector('.multi-cleanup select');s.value='both';s.dispatchEvent(new Event('change',{bubbles:true}))})()")
 await click('.multi-cleanup fieldset .primary')
 await wait("document.querySelector('.multi-repo')?.innerText.includes('merged')")
 assert.deepEqual(batchPlanArgs,[[folder],{roots:[],depth:3,prs:true},'both'])
 await click('.multi-repo details summary')
 assert(await js("document.querySelector('.multi-worktree').innerText.includes('archive.bin（未识别，保留）')"))
 assert(await js("document.querySelector('.multi-worktree').innerText.includes('session-fixture')"))
 assert(await js("document.querySelector('.multi-candidate').innerText.includes('已全部包含在默认分支')"))
 await preview('-multi')
 assert(await js("document.querySelectorAll('.multi-candidate input')[1].disabled"),'occupied branches cannot be selected')
 await click('.multi-candidate input')
 assert(await js("document.querySelector('.multi-cleanup footer button').disabled"),'remote choice is mandatory')
 await click('.multi-cleanup footer input')
 await click('.multi-cleanup footer button')
 // initial() in this fixture still returns an empty task list after progress.
 await wait("document.querySelector('.task-drawer')?.innerText.includes('清理任务')")
 await wait("document.querySelector('.task-drawer')?.innerText.includes('跨仓库清理')")
 assert.equal(batchExecuteArgs[1].scope,'both');assert.deepEqual(batchExecuteArgs[1].remotes,['origin']);assert.deepEqual(batchExecuteArgs[1].ids,['one'])
 await click('.task-title button:nth-of-type(1)')
 assert.deepEqual(copiedReport,['batch'])
 await click('.task-title button:last-child')
 await wait("!!document.querySelector('.branch-group-title .open-project')")
 await click('.branch-group-title .open-project summary')
 await click('.branch-group-title .open-project button:nth-child(3)')
 assert.deepEqual(openedProject,[folder,folder,'vscode'])
 await click('.cleanup-modes button:nth-child(2)')
 await wait("document.body.innerText.includes('squash')")
 await click('.cleanup-modes button:first-child')
 const partial={...cleanup,partial:true,scanId:'partial',candidates:candidates.map(c=>({...c,readOnly:true})),
    remotes:[{remote:'origin',ok:true,at:Date.now(),count:12,defaultBranch:'main'},
    {remote:'mirror',ok:false,at:Date.now(),message:'HTTP 500 · 远端服务异常',stale:{at:Date.now()-600000,branches:['old-feature'],defaultBranch:'main'}}]}
 const send=report=>wc.send('tool:state',{jobs:{[folder]:{cleanup:report}},history:[],tasks:[]})
 send(partial)
 await wait("document.querySelector('.remote-status')?.innerText.includes('HTTP 500')")
 assert(await js("document.querySelector('.candidate input').disabled && document.querySelector('.cleanup-actions .primary').disabled"))
 await click('.remote-detail button')
 assert.deepEqual(retried,[folder,'mirror'])
 await click('.remote-line .branch-link')
 await wait("document.querySelector('.remote-status')?.innerText.includes('origin')")
 await click('.remote-status summary')
 await wait("document.querySelector('.remote-status')?.innerText.includes('old-feature')")
 send(cleanup)
 assert(await js("document.querySelectorAll('.candidate input')[1].disabled"),'unknown worktree activity remains protected')
 await click('.candidate:nth-child(1) input')
 await click('.candidate:nth-child(3) input')
 await preview('-list')
 await click('.cleanup-actions .primary')
 await wait("document.body.innerText.includes('确认范围')")
 await click('.cleanup-actions .primary')
 assert.deepEqual(confirmed,[folder,[candidates[0].id,candidates[2].id],'scan1',false])
 await wait("document.querySelector('.task-now')?.innerText.includes('worktree remove')")
 await preview('')
 await click('.task-title button')
 assert.equal(await js(find('.task-drawer')),null)
 await click('.page-nav button:first-child')
 await click('.task-dock')
 await wait("document.querySelector('.task-meter')?.getAttribute('aria-valuenow')==='1'")
 nativeTheme.themeSource='light'
 win.setSize(850,590)
 Object.assign(task,{ended:Date.now(),failed:1,processed:2,current:null})
 Object.assign(items[1],{status:'failed',completed:['已完成的步骤'],failure:{hint:'工作区已变化',output:'error: '+ 'x'.repeat(200)}})
 wc.send('tool:cleanup-progress',{items:[task]})
 await wait("document.querySelector('.task-error')?.innerText.includes('已完成的步骤')")
 assert(await js("document.querySelector('.task-main').scrollWidth<=document.querySelector('.task-main').clientWidth"))
 await click('.copy-failure button')
 await wait("document.querySelector('.copy-failure')?.innerText.includes('已复制')")
 assert.deepEqual(copied,['job',1])
 await js("window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))")
 await wait("!document.querySelector('.task-drawer')")
 win.destroy()
 console.log('Cleanup review, scope, background, progress, failure, overflow and Escape OK')
 app.exit(0)
}).catch(e=>{console.error(e);app.exit(1)})
