const fs=require('node:fs'),path=require('node:path'),os=require('node:os')
const {projectKey}=require('../runtime/terminal.cjs')
const {git,statusArgs,redact}=require('./cleanup.cjs')

const cacheName=/(^|[\\/])(?:node_modules|\.cache|\.vite|\.turbo|\.pytest_cache|\.ruff_cache|__pycache__)(?:[\\/]|$)/i
async function checkoutStatus(folder){
  try{
    const tokens=(await git(folder,[...statusArgs,'-z'])).split('\0').filter(Boolean)
    const groups={modified:[],untracked:[],ignored:[]}
    for(let i=0;i<tokens.length;i++){
      const entry=tokens[i],status=entry.slice(0,2),name=entry.slice(3)
      const type=status==='??'?'untracked':status==='!!'?'ignored':'modified'
      const from=/[RC]/.test(status)?tokens[++i]:null
      groups[type].push({path:redact(name),...(from&&{from:redact(from)}),...(type==='ignored'&&{kind:cacheName.test(name)?'common-cache':'unidentified'})})
    }
    return {status:'known',modified:groups.modified.length,untracked:groups.untracked.length,ignored:groups.ignored.length,
      files:Object.fromEntries(Object.entries(groups).map(([key,items])=>[key,items.slice(0,100)])),
      truncated:Object.values(groups).some(items=>items.length>100)}
  }catch{return {status:'unknown',reason:'无法确认工作区内容'}}
}

function codexSessions(folder,{home=process.env.CODEX_HOME||path.join(os.homedir(),'.codex')}={}){
  const file=path.join(home,'state_5.sqlite')
  if(!fs.existsSync(file))return {source:'codex-index',status:'unavailable',reason:'未找到 Codex 会话索引',sessions:[]}
  let db
  try{
    const {DatabaseSync}=require('node:sqlite')
    db=new DatabaseSync(file,{readOnly:true});db.exec('PRAGMA query_only=ON')
    const columns=new Set(db.prepare('PRAGMA table_info(threads)').all().map(row=>row.name))
    if(!columns.has('id')||!columns.has('cwd'))throw Error('unsupported schema')
    const where=process.platform==='win32'?'lower(replace(rtrim(cwd,char(47)||char(92)),char(92),char(47)))':'rtrim(cwd,char(47))'
    const key=projectKey(folder).replaceAll('\\','/').replace(/\/+$/,'')
    const rows=db.prepare(`SELECT id,${columns.has('updated_at')?'updated_at':'NULL'} AS updated,${columns.has('archived')?'archived':'NULL'} AS archived FROM threads WHERE ${where}=? LIMIT 101`).all(key)
    return {source:'codex-index',status:'known',sessions:rows.slice(0,100).map(row=>({id:redact(row.id),updatedAt:row.updated?Number(row.updated)*1000:null,archived:row.archived==null?null:!!row.archived})),truncated:rows.length>100}
  }catch{return {source:'codex-index',status:'unknown',reason:'无法读取 Codex 会话索引',sessions:[]}}
  finally{db?.close()}
}

async function treeEvidence(tree,baseOid,{sessionLookup=codexSessions}={}){
  const checkedAt=new Date().toISOString()
  const status=tree.prunable?{status:'unknown',reason:'工作树不可用'}:await checkoutStatus(tree.worktree)
  let merge='unknown'
  if(tree.HEAD&&baseOid){
    try{await git(tree.worktree,['merge-base','--is-ancestor',tree.HEAD,baseOid]);merge='merged'}
    catch(error){if(error.code===1)merge='unmerged'}
  }
  let sessions
  try{sessions=await sessionLookup(tree.worktree)}catch{sessions={source:'codex-index',status:'unknown',reason:'会话证据不可用',sessions:[]}}
  return {path:tree.worktree,oid:tree.HEAD||null,branch:tree.branch?.replace(/^refs\/heads\//,'')||null,
    locked:!!tree.locked,lockReason:typeof tree.locked==='string'?redact(tree.locked):'',prunable:!!tree.prunable,merge,
    activity:'unknown',activityEvidence:{checkedAt,scope:'Git 工作树与锁；仅查询目录精确匹配的 Codex 会话元数据，未检查其他 Agent 和进程工作目录。无记录不代表闲置。',
      sources:[{source:'git-worktree',locked:!!tree.locked},sessions]},...status}
}

module.exports={checkoutStatus,codexSessions,treeEvidence}
