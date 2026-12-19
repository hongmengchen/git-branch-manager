const fs=require('node:fs/promises'),path=require('node:path')
const {fileURLToPath}=require('node:url')
const {createHash}=require('node:crypto')
const {execFile}=require('node:child_process')
const {promisify}=require('node:util')
const {projectKey}=require('../runtime/terminal.cjs')
const {parseRemote}=require('./review-requests.cjs')
const {git}=require('./cleanup.cjs')
const exec=promisify(execFile)
const maxAge=5*60*1000
const digest=value=>createHash('sha256').update(value).digest('hex')

function safeRemote(raw){
  try{
    if(/^https?:\/\//i.test(raw)){
      const url=new URL(raw)
      url.username='';url.password=''
      return parseRemote(url.href)
    }
    return parseRemote(raw)
  }catch{return null}
}

async function githubIdentity(remote,{run=exec}={}){
  const project=remote.project.split('/').map(encodeURIComponent).join('/')
  const {stdout}=await run('gh',['api','--hostname','github.com','repos/'+project],{
    timeout:60000,maxBuffer:4*1024*1024,windowsHide:true,
    env:{...process.env,GH_PROMPT_DISABLED:'1',GIT_TERMINAL_PROMPT:'0',GCM_INTERACTIVE:'Never'}
  })
  const value=JSON.parse(stdout)
  if(!Number.isSafeInteger(value.id)||value.id<1||typeof value.full_name!=='string'||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value.full_name))throw Error('invalid GitHub identity')
  return {id:String(value.id),project:value.full_name}
}

async function gitlabIdentity(remote,{run=exec}={}){
  const {stdout}=await run('glab',['api','--hostname',remote.host,'projects/'+encodeURIComponent(remote.project)],{
    timeout:60000,maxBuffer:4*1024*1024,windowsHide:true,
    env:{...process.env,CI:'true',GIT_TERMINAL_PROMPT:'0',GCM_INTERACTIVE:'Never'}
  })
  const value=JSON.parse(stdout)
  if(!Number.isSafeInteger(value.id)||value.id<1||typeof value.path_with_namespace!=='string'||
    !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/.test(value.path_with_namespace))throw Error('invalid GitLab identity')
  const canonical=safeRemote(value.web_url)
  if(!canonical||canonical.provider!=='gitlab'||canonical.project.toLowerCase()!==value.path_with_namespace.toLowerCase())throw Error('invalid canonical GitLab URL')
  return {id:String(value.id),project:value.path_with_namespace,host:canonical.host.toLowerCase()}
}

async function remoteIdentity(repo,name='origin',{cache,lookup=githubIdentity,lookupGitlab=gitlabIdentity,now=Date.now,fresh=false,readRemote}={}){
  if(typeof name!=='string'||!name||name.startsWith('-'))return {status:'unknown',reason:'远端名称无效'}
  let raw
  try{
    const text=await (readRemote?readRemote(repo,name):git(repo,['remote','get-url','--all',name]))
    const urls=String(text).split(/\r?\n/).filter(Boolean)
    if(urls.length!==1)return {status:'unknown',reason:'远端地址不唯一'}
    raw=urls[0]
  }catch{return {status:'unknown',reason:'无法确认远端地址'}}
  const parsed=safeRemote(raw)
  if(parsed?.provider==='github'){
    const key=parsed.host.toLowerCase()+'/'+parsed.project.toLowerCase(),at=now(),saved=cache?.get(key)
    if(!fresh&&saved&&at>=saved.at&&at-saved.at<maxAge)return {...saved.value,reused:true}
    try{
      const result=await lookup(parsed)
      if(!/^\d+$/.test(String(result.id))||!Number.isSafeInteger(Number(result.id))||Number(result.id)<1||
        typeof result.project!=='string'||!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(result.project))throw Error('invalid identity')
      const value={status:'known',kind:'github',identity:digest('github.com/id/'+result.id),repositoryId:String(result.id),
        display:'github.com/'+result.project,checkedAt:new Date(at).toISOString(),parsed:{...parsed,project:result.project}}
      cache?.set(key,{at,value})
      return value
    }catch{cache?.delete(key);return {status:'unknown',kind:'github',reason:'无法通过 GitHub API 验证仓库 ID，请检查认证、网络或地址'}}
  }
  if(parsed?.provider==='gitlab'){
    const host=parsed.host.toLowerCase(),key='gitlab/'+host+'/'+parsed.project,at=now(),saved=cache?.get(key)
    if(!fresh&&saved&&at>=saved.at&&at-saved.at<maxAge)return {...saved.value,reused:true}
    try{
      const result=await lookupGitlab(parsed)
      if(!/^\d+$/.test(String(result.id))||!Number.isSafeInteger(Number(result.id))||Number(result.id)<1||
        typeof result.project!=='string'||!/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/.test(result.project)||
        typeof result.host!=='string'||!/^[A-Za-z0-9.-]+(?::\d+)?$/.test(result.host))throw Error('invalid identity')
      const canonicalHost=result.host.toLowerCase()
      const value={status:'known',kind:'gitlab',identity:digest('gitlab/'+canonicalHost+'/id/'+result.id),repositoryId:String(result.id),
        display:canonicalHost+'/'+result.project,checkedAt:new Date(at).toISOString(),parsed:{...parsed,host:canonicalHost,project:result.project}}
      cache?.set(key,{at,value})
      return value
    }catch{cache?.delete(key);return {status:'unknown',kind:'gitlab',reason:'无法通过 GitLab API 验证仓库 ID，请检查认证、网络或地址'}}
  }
  if(parsed)return {status:'unknown',reason:'该网络远端缺少可验证的稳定仓库身份'}
  try{
    const folder=raw.startsWith('file:')?fileURLToPath(raw):path.resolve(repo,raw)
    if(!raw.startsWith('file:') && /^(?:[a-z][a-z0-9+.-]*:\/\/|[^/\\]+@[^:]+:)/i.test(raw))throw Error('unsupported')
    const real=await fs.realpath(folder)
    return {status:'known',kind:'local',identity:digest(projectKey(real)),display:'本地远端',checkedAt:new Date(now()).toISOString()}
  }catch{return {status:'unknown',reason:'远端身份无法确认'}}
}

module.exports={remoteIdentity,githubIdentity,gitlabIdentity,safeRemote,maxAge}
