// Harness Desk terminal client SDK v1. MIT. Runs on Node 24 without Electron.
const {parseArgs,stripVTControlCharacters}=require('node:util')
const path=require('node:path'),os=require('node:os')
const readline=require('node:readline')
const {stdin:input,stdout:output}=process
const clean=s=>stripVTControlCharacters(String(s)).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,' ')
function usage(message){throw Object.assign(Error(message),{code:2})}
function projectKey(value){let full=path.resolve(value);try{full=require("node:fs").realpathSync.native(full)}catch{};return process.platform==='win32'?full.toLowerCase():full}
async function service(root,manifest,options={},cmd){
 const base=path.join(os.homedir(),'.config','hmck')
 const data=process.env.LOCALAPPDATA||process.env.XDG_CONFIG_HOME||path.join(os.homedir(),'.config')
 return require('./service.cjs').connect({root,manifest,dir:path.join(base,manifest.id),cache:path.join(data,'hmck',manifest.id),
 legacy:path.join(process.env.APPDATA||data,'Branch Sync','settings.json'),worker:path.join(__dirname,'worker.cjs'),
  native:async(action,value)=>{
   // A CLI cleanup is confirmed by an explicit plan, scope, IDs and --yes.
   // Other desktop confirmations still require the desktop.
   if(cmd==='cleanup-execute'&&options.yes&&action==='confirm'&&['审查跨仓库清理','确认远端删除'].includes(value?.title))return {response:1}
   throw Error('请在桌面端确认此操作')
  },event(){},failed(){}})
}
function screen(api,o){
 if(!input.isTTY||!output.isTTY||o.json)usage('tui requires an interactive terminal')
 return new Promise((resolve,reject)=>{
 let route=api.home,rows=[],cursor=0,stack=[],busy=false,message='',search=null,closed=false,detail='',scroll=0
 let previous=[],timer
 const write=s=>output.write(s)
 function draw(){
 if(closed)return
 const h=Math.max(1,output.rows-5),w=Math.max(10,output.columns-2)
 const fit=s=>{let n=0,t='';for(const c of clean(s)){n+=c.codePointAt(0)>255?2:1;if(n>w)break;t+=c}return t}
 const start=Math.max(0,cursor-h+1)
 let lines=rows.slice(start,start+h).map((r,i)=>i+start===cursor?'\x1b[7m› '+fit(r.label)+'\x1b[0m':'  '+fit(r.label))
 if(detail)lines=detail.split('\n').slice(scroll,scroll+h).map(fit)
 const frame=['\x1b[1;36m'+fit(api.title+'   /   '+route+'   '+(o.project||''))+'\x1b[0m',fit(api.hints),'',
   ...(lines.length?lines:['  —'])]
 while(frame.length<output.rows-1)frame.push('')
 frame.push('\x1b[33m'+fit(search!==null?'/ '+search:message||'↑↓ 选择   Enter 查看   / 搜索   r 刷新   Esc 返回   q 退出')+'\x1b[0m')
 // Address only changed lines. Never blank the alternate screen between results.
 let patch=''
 for(let i=0;i<Math.min(frame.length,output.rows);i++){
   if(frame[i]!==previous[i])patch+='\x1b['+(i+1)+';1H\x1b[2K'+frame[i]
 }
 if(patch)write(patch)
 previous=frame
 }
 function resize(){previous=[];draw()}
 async function load(next,opts={},push=true){
 if(busy)return
 const nextOptions={...o,...opts}
 busy=true
 let tick=0
 const pulse=()=>{message='⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'[tick++%10]+' 正在读取…';draw()}
 pulse()
 timer=setInterval(pulse,120)
 try{
 const data=await api.query(next,nextOptions)
 if(closed)return
 const result=api.rows(next,data,nextOptions)
 const text=result?'':JSON.stringify(data,null,2)
 if(push)stack.push({route,o,rows,cursor,detail,scroll})
 const selected=!push&&rows[cursor]?.label
 route=next;o=nextOptions;rows=result||[];detail=text
 const at=selected?rows.findIndex(row=>row.label===selected):-1
 cursor=push?0:at>=0?at:Math.max(0,Math.min(cursor,rows.length-1))
 scroll=push?0:Math.min(scroll,detail.split('\n').length-1)
 message=rows.length||detail?'':'暂无记录 · Esc 返回'
 }catch(e){message='读取失败 · '+e.message}finally{clearInterval(timer);busy=false;draw()}
 }
 function close(code){
 closed=true;clearInterval(timer);input.off('keypress',key);output.off('resize',resize);input.setRawMode(false);input.pause()
 write('\x1b[0m\x1b[?25h\x1b[?1049l')
 resolve(code)
 }
 function key(str,k={}){
 if(k.ctrl&&k.name==='c')return close(130)
 if(search!==null){
 if(k.name==='escape')search=null
 else if(k.name==='backspace')search=Array.from(search).slice(0,-1).join('')
 else if(k.name==='return'){const q=search;search=null;return load(api.home,{search:q,page:'1'})}
 else if(str&&!k.ctrl&&!k.meta)search+=clean(str)
 return draw()
 }
 if(k.name==='q')return close(0)
 if(busy)return
 if(k.name==='escape'||k.name==='backspace'){
 if(!stack.length)return close(0)
 ;({route,o,rows,cursor,detail,scroll}=stack.pop());message=''
 }else if(['up','k','down','j','pageup','pagedown'].includes(k.name)){
 const delta=(['up','k','pageup'].includes(k.name)?-1:1)*(k.name.startsWith('page')?Math.max(1,output.rows-6):1)
 if(detail)scroll=Math.max(0,Math.min(scroll+delta,detail.split('\n').length-1))
 else cursor=Math.max(0,Math.min(cursor+delta,rows.length-1))
 }else if(str==='/')search=''
 else if(k.name==='r')return load(route,{},false)
 else if(k.name==='return'&&rows[cursor]){
 const item=rows[cursor]
 if(item.next)return load(item.next,item.opts)
 stack.push({route,o,rows,cursor,detail,scroll});detail=JSON.stringify(item.value,null,2);scroll=0
 }else if(api.keys?.[str])return load(api.keys[str],{project:rows[cursor]?.project||o.project,search:undefined,page:'1'})
 draw()
 }
 readline.emitKeypressEvents(input);input.setRawMode(true);input.resume();input.on('keypress',key);output.on('resize',resize)
 write('\x1b[?1049h\x1b[?25l');load(route,{},false)
 })
}
async function main(root,adapter){
 const manifest=require(path.join(root,'plugin.json'))
 const options={...Object.fromEntries([...['json','help','version','yes','final'].map(k=>[k,{type:'boolean'}]),...['project','agent','start','end','skill','search','page','limit','id','cursor'].map(k=>[k,{type:'string'}])]),...(adapter.options||{})}
 let parsed
 try{parsed=parseArgs({options,allowPositionals:true})}catch(e){usage(e.message)}
 const {values:o,positionals:[cmd=adapter.home,...extra]}=parsed
 adapter.normalizeOptions?.(cmd,o)
 const emit=v=>console.log(o.json?JSON.stringify(v):typeof v==='string'?clean(v):JSON.stringify(v,null,2))
 if(o.version)return emit(o.json?{id:manifest.id,version:manifest.version}:manifest.name+' '+manifest.version)
 if(o.help)return emit(manifest.id+' '+adapter.help+' | tui  [--project DIR] [--json] [--version] [--help]')
 if(extra.length||![...adapter.commands,'tui'].includes(cmd))usage('未知命令，请使用 --help')
 if(o.project)o.project=require("node:fs").realpathSync.native(path.resolve(o.project))
 if(cmd==='tui'&&(o.json||!input.isTTY||!output.isTTY))usage('tui requires an interactive terminal')
 if(['sync','add','configure','start','stop'].includes(cmd)&&(!o.yes||!o.project))usage('仓库操作需要明确指定 --project PATH --yes')
 const client=await (adapter.connect||service)(root,manifest,o,cmd)
 if(cmd!=='tui')process.once('SIGINT',()=>{client.close();process.exit(130)})
 const api={...adapter,title:manifest.name,query:(name,opts)=>adapter.query(client.call,name,opts)}
 try{
 if(cmd==='tui')process.exitCode=await screen(api,o)
 else {const result=await api.query(cmd,o);emit(result);if(adapter.exitCode){const code=adapter.exitCode(cmd,result);process.exitCode=code;if(code)console.error(o.json?JSON.stringify({code,error:'部分项目未知、被跳过或失败，请查看结果'}):'部分项目未知、被跳过或失败，请查看结果。')}}
 }finally{client.close()}
}
exports.run=(root,adapter)=>main(root,adapter).catch(e=>{
 const code=e.code===2?2:1
 const message=adapter.sanitizeError?adapter.sanitizeError(e.message):clean(e.message)
 console.error(process.argv.includes('--json')?JSON.stringify({error:message,code}):message)
 process.exitCode=code
})
exports.usage=usage
exports.projectKey=projectKey
