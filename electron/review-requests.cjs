const path=require('node:path')
const fs=require('node:fs')
const {execFile}=require('node:child_process')
const {promisify}=require('node:util')
const exec=promisify(execFile)

function parseRemote(raw){
  if(typeof raw!=='string'||raw.length>4096)return null
  try {
    const scp=raw.match(/^[^@/\s]+@([^:/\s]+):(.+)$/)
    const url=new URL(scp?`ssh://${scp[1]}/${scp[2]}`:raw)
    if(!['ssh:','https:','http:'].includes(url.protocol)||!url.hostname||url.password||url.search||url.hash)return null
    const host=url.hostname.toLowerCase(), port=url.port
    const parts=url.pathname.replace(/^\/+|\/+$/g,'').replace(/\.git$/i,'').split('/').map(decodeURIComponent)
    if(parts.length<2||parts.some(p=>!p||p==='.'||p==='..'||/[\x00-\x20\\/]/.test(p)))return null
    if(host==='github.com'&&parts.length!==2)return null
    return {host:port?`${host}:${port}`:host,project:parts.join('/'),provider:host==='github.com'?'github':'gitlab'}
  }catch{return null}
}
function executable(name){
  if(process.platform==='win32'&&process.env.LOCALAPPDATA){
    const file=path.join(process.env.LOCALAPPDATA,'Programs',name,`${name}.exe`)
    if(fs.existsSync(file))return file
  }
  return name
}
function formatError(error,provider){
  const cli=provider==='github'?'gh':'glab'
  if(error.code==='ENOENT')return `未找到 ${cli}，请安装并登录后重试。`
  if(error.killed||error.signal==='SIGTERM')return '请求超时，请检查网络后重试。'
  const msg=String(error.stderr||'')
  if(/\b(401|403)\b|unauthori[sz]ed|forbidden|not logged|authenticate/i.test(msg))return `认证失败或权限不足，请检查 ${cli} 登录状态。`
  if(/\b404\b|not found/i.test(msg))return '找不到远程项目，或当前账号没有访问权限。'
  return `无法读取合并请求，请检查 ${cli} 登录状态、远程地址和网络。`
}
async function listRemote(remote,run=exec){
  const project=remote.project.split('/').map(encodeURIComponent).join('/')
  const github=remote.provider==='github'
  const args=github?['api','--hostname',remote.host,`repos/${project}/pulls?state=all&per_page=100`,'--paginate','--slurp']:
    ['api','--hostname',remote.host,`projects/${encodeURIComponent(remote.project)}/merge_requests?scope=all&state=all&per_page=100`,'--paginate','--output','ndjson']
  try{
    const {stdout}=await run(executable(github?'gh':'glab'),args,{timeout:60000,maxBuffer:32*1024*1024,windowsHide:true,env:{...process.env,GH_PROMPT_DISABLED:'1',GIT_TERMINAL_PROMPT:'0',GCM_INTERACTIVE:'Never'}})
    const data=github?JSON.parse(stdout).flat():stdout.split(/\r?\n/).filter(Boolean).flatMap(line=>{const value=JSON.parse(line);return Array.isArray(value)?value:[value]})
    return {items:data.filter(x=>Number.isSafeInteger(github?x.number:x.iid)).map(x=>({id:github?x.number:x.iid,title:String(x.title||''),state:github?(x.state==='open'?'open':x.merged_at?'merged':'closed'):(x.state==='opened'?'open':x.state),draft:!!(x.draft||x.work_in_progress),author:String((github?x.user:x.author)?.login||(github?x.user:x.author)?.username||''),source:String((github?x.head?.ref:x.source_branch)||''),target:String((github?x.base?.ref:x.target_branch)||''),updatedAt:x.updated_at||'',sourceOid:String((github?x.head?.sha:x.sha)||''),mergeCommit:String(x.merge_commit_sha||'')}))}
  }catch(error){return {items:[],error:formatError(error,remote.provider)}}
}
function requestUrl(remote,id){
  if(!Number.isSafeInteger(id)||id<1)return null
  const project=remote.project.split('/').map(encodeURIComponent).join('/')
  return `https://${remote.host}/${project}/${remote.provider==='github'?'pull':'-/merge_requests'}/${id}`
}
module.exports={parseRemote,listRemote,requestUrl,formatError}
