const { execFile } = require('node:child_process')
const { promisify, stripVTControlCharacters } = require('node:util')
const {createHash}=require('node:crypto')
const exec = promisify(execFile)
const { projectKey } = require('../runtime/terminal.cjs')
const {parseRemote}=require('./review-requests.cjs')
const worktreeArgs = ['worktree','list','--porcelain','-z']
const statusArgs = ['status','--porcelain=v1','--untracked-files=all','--ignored=matching','--ignore-submodules=none']

function redact(text) {
  return stripVTControlCharacters(String(text))
    .replace(/(?:https?|ssh|git|file):\/\/[^\s'"]+|(?:\S+@)?[\w.-]+:[\w./-]+\.git\b/gi, '[remote]')
    .replace(/(?:authorization|private-token|password|passwd|access_token|token|secret|api[_-]?key)\s*[:=]\s*[^\r\n]+/gi, '[redacted]')
    .replace(/(--(?:token|password|access-token|private-token)\s+)(?:"[^"\r\n]*"|'[^'\r\n]*'|\S+)/gi, '$1[redacted]')
    .replace(/\bBearer\s+[^\s'"]+/gi,'Bearer [redacted]')
    .replace(/\b(?:glpat-|github_pat_|gh[pousr]_)[\w-]+/gi, '[redacted]')
    .replace(/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e]/g, ' ').trim()
}

function diagnostic(err) {
  // --porcelain puts per-ref push failures on stdout. stderr may contain only the generic footer.
  const text = [err.stdout, err.stderr].filter(Boolean).join('\n') || err.message
  const cleaned = redact(text)
  const output = cleaned.length>16384 ? cleaned.slice(0,8192)+'\n… 输出过长，中间内容已省略 …\n'+cleaned.slice(-8192) : cleaned
  // Only classify explicit local hook failures. A push footer alone proves nothing.
  const prePush=cleaned.match(/^(?!remote:)[^\r\n]*?\bhusky\s*-\s*pre-push (?:script |hook )?failed(?:\s*\(code (\d+)\))?/im)
  if (!err.killed && prePush) {
    const codes=[...new Set(cleaned.match(/\bTS\d{4,5}\b/g)||[])].slice(0,6)
    const why=codes.length?'TypeScript 类型检查失败（'+codes.join('、')+'）':/typecheck:.*tsc\b/i.test(cleaned)?'类型检查失败':'本地检查失败'
    const status=prePush[1]?'（退出码 '+prePush[1]+'）':''
    return {code:'local-pre-push',hint:'本地 Husky pre-push 拦截了推送'+status+'。'+why+'，请修复后重新审查。',output,exit:err.code??null}
  }
  const cases = [
    [/protected branch|protected ref|not allowed to delete.*protected/i, 'protected', '远端保护规则拒绝删除。请核对分支保护设置。'],
    [/stale info|cannot lock ref|expected [a-f0-9]{7,}|状态已变化/i, 'changed', '引用或工作区已变化，请重新扫描并审查。'],
    [/remote ref does not exist|couldn't find remote ref/i, 'missing', '远端分支已不存在，请刷新候选。'],
    [/permission denied|access denied|not allowed|authentication failed|403\b/i, 'permission', '请核对认证状态和远端删除权限。'],
    [/hook declined|hook rejected|prohibited by/i, 'hook', '远端钩子拒绝了操作，请查看服务端提示。'],
    [/denying ref deletion|deletion prohibited/i, 'policy', '远端禁止删除引用。'],
    [/not fully merged|not yet merged/i, 'local-merge', '本地 Git 尚未确认合并，请核对当前分支及上游。'],
    [/timed out|could not resolve|connection reset|unable to access|network is unreachable/i, 'network', '连接异常，请核对网络后重新扫描。'],
    [/remote rejected/i, 'rejected', '远端拒绝了操作，请查看逐引用结果。']
  ]
  const [,code,hint] = err.killed ? [null,'timeout','Git 命令超时，请重新扫描确认实际状态。'] :
    cases.find(([pattern]) => pattern.test(output)) || [null,'unknown','Git 未说明具体原因，请核对命令输出及服务端日志。']
  return { code, hint, output, exit: err.code ?? err.signal ?? null }
}

function command(repo, args) {
  return ['git','-C',repo,...args].map(s => /^[\w./:=@+-]+$/.test(s) ? s : "'"+s.replaceAll("'","''")+"'").join(' ')
}

async function git(repo, args, report, label) {
    const step = { label, cwd: repo, command: redact(command(repo,args)), started: Date.now() }
  report?.(step)
  try {
    const result = await exec('git', ['-C', repo, ...args], {
      windowsHide:true, timeout:60000, maxBuffer:16*1024*1024,
      env:{...process.env,GIT_OPTIONAL_LOCKS:'0',GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0',GCM_INTERACTIVE:'Never'}
    })
    report?.({...step, ended:Date.now(), exit:0})
    return result.stdout
  } catch (error) {
    error.failure = diagnostic(error)
    report?.({...step, ended:Date.now(), ...error.failure})
    throw error
  }
}

function parseWorktrees(raw) {
  return raw.split('\0\0').filter(Boolean).map(block => Object.fromEntries(block.split('\0').filter(Boolean).map(line => {
    const i = line.indexOf(' ')
    return i < 0 ? [line, true] : [line.slice(0,i),line.slice(i+1)]
  })))
}

const maxAge=5*60*1000

function remoteFingerprint(raw) {
  try{
    let safe=raw
    if(/^https?:\/\//i.test(raw)){
      const url=new URL(raw);url.username='';url.password='';url.search='';url.hash='';safe=url.href
    }
    const parsed=parseRemote(safe)
    if(parsed)return createHash('sha256').update(parsed.host+'/'+(parsed.provider==='github'?parsed.project.toLowerCase():parsed.project)).digest('hex')
    if(/^(?:[a-z][a-z0-9+.-]*:\/\/|[^/\\]+@[^:]+:)/i.test(raw))return 'unsupported'
    return createHash('sha256').update(raw).digest('hex')
  }catch{return 'unsupported'}
}

// Server output can contain credentials and private hostnames. Only return classified hints.
function remoteFailure(error) {
  const text=error.stderr||error.message||''
  const status=text.match(/(?:returned error:|HTTP(?:\/[\d.]+)?(?: error)?[: ]+)\s*([45]\d\d)\b/i)?.[1]
  if(status)return 'HTTP '+status+(/^5/.test(status)?' · 远端服务异常':' · 请核对权限或地址')
  if(error.killed||/timed? out/i.test(text))return '连接超时'
  if(/not found|does not appear to be a git repository/i.test(text))return '仓库不存在或不可访问'
  if(/permission denied|access denied|authentication failed/i.test(text))return '认证或访问权限不足'
  if(/could not resolve|unable to access|unreachable|connection refused/i.test(text))return '网络或域名解析失败'
  return '无法读取远端引用'
}

async function inspectRemotes(run,cache=new Map(),retry) {
  const names=(await run(['remote'])).trim().split(/\r?\n/).filter(Boolean)
  for(const key of cache.keys())if(!names.includes(key))cache.delete(key)
  if(!names.includes('origin'))names.unshift('origin')
  if(retry!==undefined && !names.includes(retry))throw Error('远端列表已变化，请刷新')
  const states=[],remotes=[]
  for(const remote of names){
    const prior=cache.get(remote)
    const failed=message=>{
      const last=prior?.last
      const info={remote,ok:false,at:Date.now(),message}
      if(last)info.stale={at:last.at,defaultBranch:last.defaultBranch,branches:last.refs.map(r=>r.name)}
      cache.set(remote,{info,last})
      remotes.push(info)
    }
    if(remote.startsWith('-')){failed('远端名称无效');continue}
    try{
      const urls=(await run(['remote','get-url','--all',remote])).trim().split(/\r?\n/)
      const push=(await run(['remote','get-url','--push','--all',remote])).trim().split(/\r?\n/)
      if(!urls[0]||urls.length!==1||push.length!==1||urls[0]!==push[0]){
        failed('读取和推送地址不一致');continue
      }
      const fingerprint=remoteFingerprint(urls[0])
      if(retry && retry!==remote){
        if(!prior){failed('尚未检查');continue}
        if(!prior.info.ok){remotes.push(prior.info);continue}
        const age=Date.now()-prior.last.at
        if(prior.last.fingerprint!==fingerprint || age<0 || age>=maxAge){
          failed('上次检查已过期或地址已变更，请重试');continue
        }
        states.push(prior.last)
        remotes.push({...prior.info,reused:true})
        continue
      }
      const lines=(await run(['ls-remote','--symref',remote,'HEAD','refs/heads/*'],'核对远端 '+remote)).trim().split(/\r?\n/)
      const head=lines.find(line=>/^ref: refs\/heads\/.+\tHEAD$/.test(line))
      if(!head){failed('无法确认默认分支');continue}
      const defaultBranch=head.slice('ref: refs/heads/'.length,-5)
      const refs=lines.map(line=>line.match(/^([0-9a-f]{40,64})\trefs\/heads\/(.+)$/)).filter(Boolean)
        .map(m=>({oid:m[1],name:m[2]}))
      if(!refs.some(r=>r.name===defaultBranch)){failed('默认分支引用缺失');continue}
      const at=Date.now()
      const last={remote,defaultBranch,refs,at,fingerprint,names:new Set(refs.map(r=>'refs/heads/'+r.name))}
      const info={remote,ok:true,at,defaultBranch,count:refs.length}
      cache.set(remote,{last,info})
      states.push(last)
      remotes.push(info)
    }catch(error){failed(remoteFailure(error))}
  }
  return {states,remotes,partial:remotes.some(r=>!r.ok)}
}

async function ancestor(run,older,newer,cwd) {
  try{await run(['merge-base','--is-ancestor',older,newer],'核对安全删除基准',cwd);return true}
  catch(error){if(error.code===1)return false;throw error}
}

async function deletionBasis(isAncestor,item,worktrees,baseOid,repo) {
  const local=item.local,upstream=local?.upstream
  if(!local || local.worktree || item.detached)return null
  try{
    if(upstream?.trackingOid){
      const safe=await isAncestor(local.oid,upstream.trackingOid)
      return {status:safe?'safe':'blocked',source:'upstream',ref:upstream.trackingRef,oid:upstream.trackingOid,cwd:repo,
        reason:safe?'本地 Git 上游包含该分支':'本地 Git 上游未包含该分支，安全删除会失败'}
    }
    for(const tree of worktrees){
      if(tree.prunable||!tree.HEAD||!tree.worktree)continue
      if(await isAncestor(local.oid,tree.HEAD) && await isAncestor(tree.HEAD,baseOid))
        return {status:'safe',source:'head',ref:'HEAD',oid:tree.HEAD,cwd:tree.worktree,
          reason:'使用已包含该分支且属于远端默认分支的现有工作树 HEAD'}
    }
    return {status:'blocked',source:'head',ref:'HEAD',oid:null,cwd:null,
      reason:'没有可验证的现有工作树 HEAD 包含该分支；请先核对主线并重新扫描'}
  }catch{return {status:'unknown',source:'unknown',ref:null,oid:null,cwd:null,reason:'无法核实 Git 安全删除基准'}}
}

async function leadingCommits(run,local,baseOid,repo){
  const upstream=local?.upstream
  if(!upstream?.oid||!Number.isSafeInteger(upstream.ahead))return null
  if(!upstream.ahead)return {status:'none',count:0,commits:[],truncated:false}
  try{
    const raw=await run(['log','--format=%H%x00%s','-n','50',upstream.oid+'..'+local.oid],'核对领先提交',repo)
    const commits=[]
    for(const line of raw.split(/\r?\n/).filter(Boolean)){
      const [oid,subject='']=line.split('\0')
      if(!/^[a-f0-9]{40,64}$/.test(oid))throw Error('invalid commit')
      const included=local.ahead===0?true:await ancestor(run,oid,baseOid,repo)
      commits.push({oid,subject:redact(subject),includedInDefault:included})
    }
    const truncated=upstream.ahead>commits.length
    const status=local.ahead===0?'contained':commits.some(c=>!c.includedInDefault)?'unmerged':'unknown'
    return {status,count:upstream.ahead,commits,truncated}
  }catch{return {status:'unknown',count:upstream.ahead,commits:[],truncated:true}}
}

async function scanCleanup(repo, protectedBranch, { only, report, cache, retry, inventoryCounts } = {}) {
  const run = (args, label = '复核分支', cwd = repo) => git(cwd,args,report,label)
  // Every destructive review bypasses the retry cache, including linked cleanup.
  const {states,remotes,partial}=await inspectRemotes(run,only?undefined:cache,only?undefined:retry)
  const origin=states.find(s=>s.remote==='origin')
  const base=origin?.refs.find(ref=>ref.name===origin.defaultBranch)
  const unavailable=error=>({base:'',candidates:[],review:[],blocked:[],partial:true,unavailable:true,error,remotes})
  if(!base)return unavailable('无法确认 origin 默认分支，清理已停用。')
  try { await run(['cat-file','-e',base.oid+'^{commit}']) }
  catch { return unavailable('默认分支的最新提交尚未获取，请先同步或运行 git fetch。') }
  const activeRoot = projectKey((await run(['rev-parse','--show-toplevel'])).trim())
  const protectedNames = new Set([...(Array.isArray(protectedBranch)?protectedBranch:[protectedBranch]),...states.map(s=>s.defaultBranch)])
  const worktrees = parseWorktrees(await run(worktreeArgs,'核对工作树'))
  const fields = '%(refname)%00%(objectname)%00%(committerdate:unix)%00%(tree)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream)'
  // Batch the read-only same-base comparison. Remote-only tips and detached
  // worktrees may be absent here. Never trust cached counts at deletion time.
  const list = format => run(['for-each-ref','--format='+format,'refs/heads/','refs/remotes/'])
  let lines
  if (!only) {
    try { lines = await list(fields+'%00%(ahead-behind:'+base.oid+')') }
    catch (error) {
      // Older Git lacks the atom. Do not swallow unrelated failures or cancellation.
      if (error.killed || !/ahead-behind/i.test(error.stderr || '')) throw error
    }
  }
  if (lines === undefined) lines = await list(fields)
  const counts = new Map()
  const rows=lines.split(/\r?\n/).filter(Boolean).map(line=>line.split('\0'))
  for (const [,oid,,,,,,delta] of rows) {
    if (!only && /^\d+ \d+$/.test(delta)) {
      const [ahead,behind] = delta.split(' ').map(Number)
      if (Number.isSafeInteger(ahead) && Number.isSafeInteger(behind)) counts.set(oid,{ahead,behind})
    }
  }
  const refOids=new Map(rows.map(([ref,oid])=>[ref,oid]))
  // Also cover protected/occupied tips excluded from the recommendation pass.
  // Never use these output-only counts for destructive revalidation.
  if(!only && inventoryCounts)for(const [oid,delta] of counts)inventoryCounts.set(oid,delta)
  const localDefault={ref:'refs/heads/'+origin.defaultBranch,oid:refOids.get('refs/heads/'+origin.defaultBranch)||null}
  const trackingDefault={ref:'refs/remotes/origin/'+origin.defaultBranch,oid:refOids.get('refs/remotes/origin/'+origin.defaultBranch)||null}
  if(localDefault.oid){
    try{
      const cached=counts.get(localDefault.oid)
      if(cached) Object.assign(localDefault,cached)
      else {
        const delta=(await run(['rev-list','--left-right','--count',localDefault.oid+'...'+base.oid],'核对本地主线')).trim().split(/\s+/).map(Number)
        if(delta.length===2&&delta.every(Number.isSafeInteger))[localDefault.ahead,localDefault.behind]=delta
      }
    }catch{localDefault.status='unknown'}
  }
  const meta = new Map(), groups = new Map()
  function group(name) {
    if (!groups.has(name)) groups.set(name,{id:'branch:'+name,name,base:base.oid,baseRef:'origin/'+origin.defaultBranch,local:null,remotes:[]})
    return groups.get(name)
  }
  for (const [ref,oid,stamp,tree,remote,upstream,trackingRef] of rows) {
    meta.set(oid,{stamp:Number(stamp)*1000,tree})
    if (!ref.startsWith('refs/heads/')) continue
    const item=group(ref.slice(11))
    const wt=worktrees.find(w=>w.branch===ref)
    item.local={oid,worktree:wt?.worktree||''}
    const source=states.find(s=>s.remote===remote)
    if (remote && upstream?.startsWith('refs/heads/')) {
      const found=source?.refs.find(r=>'refs/heads/'+r.name===upstream)
      const trackingOid=refOids.get(trackingRef)||null
      const oid=remote==='.'?trackingOid:found?.oid||null
      item.local.upstream={remote,ref:upstream,oid,status:remote==='.'?(oid?'present':'missing'):!source?'unknown':found?'present':'missing',
        trackingRef:trackingRef||null,trackingOid}
    }
    item.gone=!partial && !!source && upstream?.startsWith('refs/heads/') && !source.names.has(upstream)
  }
  for (const state of states) for (const ref of state.refs) {
    group(ref.name).remotes.push({remote:state.remote,oid:ref.oid, fingerprint:state.fingerprint})
  }
  const items=[...groups.values()]
  for (const wt of worktrees) if (wt.detached && wt.HEAD && wt!==worktrees[0]) {
    items.push({id:'worktree:'+wt.worktree,name:'分离工作树 · '+wt.HEAD.slice(0,9),base:base.oid,baseRef:'origin/'+origin.defaultBranch,detached:true,
      local:{oid:wt.HEAD,worktree:wt.worktree},remotes:[]})
  }
  // Reuse one comparison per distinct tip. Bound concurrent Git processes on Windows.
  // Single-item revalidation stays sequential so each journal entry has a start and a finish.
  const pending=new Map()
  const upstreamCounts=new Map()
  // Share in-flight checks only within this inventory. A deletion review
  // (only) always re-runs both checks, even when their OID pairs coincide.
  const ancestry=new Map()
  function isAncestor(older,newer) {
    if(only)return ancestor(run,older,newer,repo)
    const pair=older+'..'+newer
    if(!ancestry.has(pair))ancestry.set(pair,ancestor(run,older,newer,repo))
    return ancestry.get(pair)
  }
  function comparison(oid) {
    if (counts.has(oid)) return counts.get(oid)
    if (!pending.has(oid)) pending.set(oid,compare(oid))
    return pending.get(oid)
  }
  async function compare(oid) {
    const text=await run(['rev-list','--left-right','--count',oid+'...'+base.oid],'核对合并状态')
    const [ahead,behind]=text.trim().split(/\s+/).map(Number)
    if (![ahead,behind].every(Number.isSafeInteger)) throw Error('无法确认提交数')
    return {ahead,behind}
  }
  const candidates=[], review=[], blocked=[]
  const trees=only ? null : new Set((await run(['log','-256','--first-parent','--format=%T',base.oid])).trim().split(/\r?\n/))
  let next=0
  async function worker() {
    while(next<items.length) await classify(items[next++])
  }
  async function classify(item) {
    if (only && item.id!==only) return
    const refs=[item.local,...item.remotes].filter(Boolean)
    const dates=refs.map(r=>meta.get(r.oid)?.stamp)
    const age=dates.every(Boolean)?Math.max(0,Math.floor((Date.now()-Math.max(...dates))/86400000)):null
    const wt=item.local?.worktree && worktrees.find(w=>w.worktree===item.local.worktree)
    const reject=(reason,manual=false)=> (manual?review:blocked).push({id:item.id,name:item.name,worktree:item.local?.worktree||'',age,reason})
    if (protectedNames.has(item.name)) { reject('默认或同步目标分支'); return }
    if (wt && (wt===worktrees[0] || projectKey(wt.worktree)===activeRoot || wt.locked || wt.prunable || wt.HEAD!==item.local.oid)) { reject('主工作树、当前工作树、锁定或状态异常'); return }
    if (worktrees.filter(w=>w.branch==='refs/heads/'+item.name).length>(item.local?1:0)) { reject('多个工作树正在使用'); return }
    if (wt) {
      try {
        const status=await run(statusArgs,'检查工作树内容',wt.worktree)
        if (status.trim()) { reject('工作树含修改、未跟踪或忽略文件');return }
      } catch { reject('无法确认工作树状态');return }
      // Clean files do not establish that an editor, agent or other process
      // has stopped using this checkout. Keep it until activity is known.
      reject('工作树占用中；无法可靠确认活动状态，默认保留');return
    }
    try {
      for(const ref of refs) Object.assign(ref,await comparison(ref.oid))
    } catch { reject('提交不可用，请先获取最新引用');return }
    if(item.local?.upstream?.oid) {
      try {
        const pair=item.local.upstream.oid+'..'+item.local.oid
        const readCount=()=>run(['rev-list','--count',pair],'核对上游差异')
        if(!only && !report && !upstreamCounts.has(pair)){
          upstreamCounts.set(pair,item.local.upstream.oid===item.local.oid ? '0' : readCount())
        }
        const count=(await (only||report ? readCount() : upstreamCounts.get(pair))).trim()
        if(!/^\d+$/.test(count)) throw Error('invalid count')
        item.local.upstream.ahead=Number(count)
      } catch { reject('无法核实上游提交，请先获取最新引用');return }
    }
    if(item.local?.upstream) item.local.upstream.leading=await leadingCommits(run,item.local,base.oid,repo)
    if (refs.some(r=>r.ahead!==0)) {
      if (trees && refs.every(r=>!r.ahead || trees.has(meta.get(r.oid)?.tree))) reject('与主线近期快照一致，可能已压缩合并',true)
      else if (age>=30) reject('超过 30 天未提交，仍有独有提交',true)
      else reject('存在尚未合并的提交')
      return
    }
    const behind=Math.min(...refs.map(r=>r.behind))
    const reasons=['已合并']
    if(item.local?.upstream?.ahead) reasons.push('本地领先上游 '+item.local.upstream.ahead+' 个提交，删除时需复核')
    if(item.gone) reasons.push('上游已删除')
    if(wt) reasons.push('工作树干净')
    if(partial && !item.detached){item.readOnly=true;reasons.push('远端未全部核实，仅供查看')}
    if(!partial && !item.remotes.length && !item.detached) reasons.push('仅本地')
    if(age>=30) reasons.push('最近提交距今 '+age+' 天')
    if(item.local) item.local.deletion=await deletionBasis(isAncestor,item,worktrees,base.oid,repo)
    item.recommendation={age,behind,reasons,score:(item.gone?40:0)+(partial||item.remotes.length?0:20)+(wt?10:0)+Math.min(15,Math.floor((age||0)/7))+Math.min(10,behind)}
    candidates.push(item)
  }
  await Promise.all(Array.from({length:only || report ? 1 : 4},worker))
  for (const rows of [review,blocked]) rows.sort((a,b)=>a.name.localeCompare(b.name))
  candidates.sort((a,b)=>b.recommendation.score-a.recommendation.score||a.name.localeCompare(b.name))
  return {base:'origin/'+origin.defaultBranch,baseOid:base.oid,defaultBranch:origin.defaultBranch,localDefault,trackingDefault,checkedAt:Date.now(),candidates,review,blocked,partial,remotes,inventory:items}
}

function identity({id,name,base,baseRef,local,remotes,detached}) {
  return JSON.stringify({id,name,base,baseRef,local,remotes,detached})
}

async function removeCandidate(repo, protectedBranch, candidate, {report,remote=false,local=true,beforeStep,onOperation}={}) {
  if(candidate.readOnly)throw Error('过期或不完整的记录仅供查看，请重新审查。')
  const result=await scanCleanup(repo,protectedBranch,{only:candidate.id,report})
  const current=result.candidates.find(item=>item.id===candidate.id)
  if(result.unavailable || current?.readOnly)throw Error(result.error || '远端未全部核实，请重试后重新审查。')
  if (!current || identity(current)!==identity(candidate)) throw Error('分支、基准或工作区状态已变化，请重新审查。')
  if (typeof local!=='boolean' || (!local && !remote) || (local && !current.local && !remote)) throw Error('没有可清理的所选引用。')
  const completed=[]
  async function execute(args,label,cwd=repo,operation) {
    try{
      await git(cwd,args,report,label)
      completed.push(label)
      onOperation?.(operation,'completed')
    }catch(error){
      let effect='unknown'
      try{
        if(operation?.kind==='local'){
          try{await git(repo,['show-ref','--verify','--quiet',operation.ref],report,'核对失败后的本地引用');effect='present'}
          catch(check){if(check.code===1)effect='absent_after_error';else throw check}
          if(effect==='absent_after_error')completed.push('本地引用已消失，但 Git 返回失败；请核对分支配置')
        }else if(operation?.kind==='remote'){
          const rows=(await git(repo,['ls-remote','--refs','--',operation.remote,operation.ref],report,'核对失败后的远端引用')).trim().split(/\r?\n/).filter(Boolean)
          effect=!rows.length?'absent_after_error':rows.some(row=>row.startsWith(operation.oid+'\t'))?'present':'changed'
        }
      }catch{}
      onOperation?.(operation,'failed',error,effect)
      throw error
    }
  }
  try {
    const selected=Array.isArray(remote)?remote:[]
    if(selected.some(name=>!current.remotes.some(r=>r.remote===name)))throw Error('远端已经变化。')
    if(current.local?.upstream?.ahead) {
      const latest=await scanCleanup(repo,protectedBranch,{only:candidate.id,report})
      const verified=latest.candidates.find(item=>item.id===candidate.id)
      if(latest.unavailable || verified?.readOnly || !verified || identity(verified)!==identity(candidate)) throw Error('分支或远端状态已变化，请重新审查。')
    }
    const localRef=local?current.local:null
    if(localRef?.worktree) {
      const trees=parseWorktrees(await git(repo,worktreeArgs,report,'复核工作树位置'))
      const wt=trees.find(w=>w.worktree===localRef.worktree)
      if(!wt || wt===trees[0] || wt.locked || wt.prunable || wt.HEAD!==localRef.oid ||
        (current.detached ? !wt.detached : wt.branch!=='refs/heads/'+current.name) ||
        (await git(localRef.worktree,statusArgs,report,'复核工作树内容')).trim()) throw Error('工作树状态已变化，请重新审查。')
      await beforeStep?.('worktree',current)
      await execute(['worktree','remove','--',localRef.worktree],'移除工作树 '+localRef.worktree,repo,{kind:'worktree'})
    }
    if(localRef && !current.detached) {
      await beforeStep?.('local',current)
      const oid=await git(repo,['rev-parse','--verify','refs/heads/'+current.name],report,'复核本地引用')
      if(oid.trim()!==localRef.oid) throw Error('本地分支状态已变化，请重新审查。')
      const basis=localRef.deletion
      if(basis?.status!=='safe'||!basis.cwd||!basis.oid)throw Error(basis?.reason||'无法核实 Git 安全删除基准，请重新审查。')
      const ref=basis.source==='head'?'HEAD':basis.ref
      const checked=(await git(basis.cwd,['rev-parse','--verify',ref],report,'复核安全删除基准')).trim()
      if(checked!==basis.oid)throw Error('Git 安全删除基准已变化，请重新审查。')
      await execute(['branch','-d','--',current.name],'删除本地 '+current.name,basis.cwd,{kind:'local',ref:'refs/heads/'+current.name,oid:localRef.oid})
    }
    const targets=current.remotes.filter(r=>remote===true || selected.includes(r.remote))
    if(targets.length){
      // Worktrees and local refs may have changed since the original scan.
      // Re-read all remotes and the default branch before any remote deletion.
      const latest=await scanCleanup(repo,protectedBranch,{only:candidate.id,report})
      const verified=latest.candidates.find(item=>item.id===candidate.id)
      if(latest.unavailable || verified?.readOnly || !verified || verified.base!==current.base ||
        verified.baseRef!==current.baseRef || JSON.stringify(verified.remotes)!==JSON.stringify(current.remotes) ||
        (localRef && verified.local) || (!localRef && identity(verified)!==identity(current)))
        throw Error('默认分支、远端引用或工作树状态已变化，请重新审查。')
      for (const target of targets) {
        await beforeStep?.('remote',current,target)
        const ref='refs/heads/'+current.name
        await execute(['push','--porcelain','--no-follow-tags','--force-with-lease='+ref+':'+target.oid,'--',target.remote,':'+ref],'删除远端 '+target.remote+'/'+current.name,repo,{kind:'remote',remote:target.remote,ref,oid:target.oid})
      }
    }
  } catch(err) {
    err.completed=[...completed,...(err.completed||[])]
    throw err
  }
}
function failureLog(task,index){
  const item=task?.items?.[index]
  if(!Number.isInteger(index)||!item?.failure)throw Error('未找到失败记录。')
  const last=item.steps?.at(-1),f=item.failure
  return redact(['Git Branch Manager · 清理失败',new Date(task.started).toISOString(),
    '仓库 '+task.repo,'目标 '+item.name,item.worktree&&'工作树 '+item.worktree,
    last?.cwd&&'目录 '+last.cwd,last?.command&&'命令 '+last.command,
    'Git 退出码 '+(f.exit??last?.exit??'未知'),item.completed?.length&&'已完成 '+item.completed.join('、'),
    f.hint,'',f.output].filter(v=>typeof v==='string').join('\n'))
}

module.exports={remoteFailure,failureLog,scanCleanup,removeCandidate,diagnostic,redact,parseWorktrees,identity,git,statusArgs,worktreeArgs}
