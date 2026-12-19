const fs = require('node:fs/promises')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { removeCandidate, diagnostic } = require('./cleanup.cjs')
const {executePlan,validateSelection}=require('./cleanup-plan.cjs')

function summary(task) {
  const {items,...info}=task
  const current=items.find(i=>i.status==='running')
  const failed=items.filter(i=>i.status==='failed').length
  const done=items.filter(i=>i.status==='done').length
  const skipped=items.filter(i=>i.status==='skipped').length
  return {...info,total:items.length,done,failed,skipped,processed:done+failed+skipped,
    current:current && {name:current.name,worktree:current.worktree, ...current.steps.at(-1)}}
}

async function createTasks(cache, publish, remove=removeCandidate) {
  const file=path.join(cache,'cleanup-tasks.json')
  let tasks=[], writes=Promise.resolve(), saving=0, warning=''
  try {
    tasks=JSON.parse(await fs.readFile(file,'utf8'))
    if (!Array.isArray(tasks)) throw Error('invalid journal')
    for (const task of tasks) for(const item of task.items){
      if(item.failure?.code==='unknown' && item.failure.output){
        const next=diagnostic({message:item.failure.output,code:item.failure.exit})
        if(next.code==='local-pre-push')item.failure=next
      }
    }
    for (const task of tasks) if (!task.ended) {
      task.interrupted=true
      task.ended=Date.now()
      for (const item of task.items) if (['waiting','running'].includes(item.status)) item.status='interrupted'
    }
  } catch (error) {
    if (error.code!=='ENOENT') {
      tasks=[]
      warning='无法读取之前的记录，请检查日志文件。'
      await fs.rename(file,file+'.invalid-'+Date.now()).catch(()=>{})
    }
  }
  const list=()=>tasks.map(summary)
  const notify=()=>publish(list(),warning)
  function save(){
    saving++
    writes=writes.then(async()=>{
      await fs.writeFile(file+'.tmp',JSON.stringify(tasks),{mode:0o600})
      await fs.rename(file+'.tmp',file)
    }).catch(()=>{warning='无法保存任务日志，本次记录仅在当前进程可见。';notify()}).finally(()=>saving--)
    return writes
  }
  async function run(repo, candidates, remote) {
    const task={id:randomUUID(),repo:repo.path,remote:Array.isArray(remote)?remote.length>0:remote,started:Date.now(),
      items:candidates.map(c=>({name:c.name,worktree:c.local?.worktree,status:'waiting',steps:[]}))}
    tasks.unshift(task)
    tasks=tasks.filter((t,i)=>i<20 || !t.ended)
    notify()
    await save()
    for (const [i,candidate] of candidates.entries()) {
      const item=task.items[i]
      item.status='running'
      const report=step=>{
        if(step.ended) item.steps[item.steps.length-1]=step
        else item.steps.push(step)
        if (!step.ended || step.exit) notify()
      }
      try {
        await remove(repo.path,repo.branch,candidate,{report,remote})
        item.status='done'
      } catch(err) {
        item.status='failed'
        item.failure=err.failure || diagnostic(err)
        item.completed=err.completed || []
      }
      item.ended=Date.now()
      notify()
      await save()
    }
    task.ended=Date.now()
    notify()
    await save()
    return summary(task)
  }
  function startPlan(plan,options){
    const selected=validateSelection(plan,options)
    const task={id:randomUUID(),repo:'跨仓库清理',remote:options.scope!=='local',started:Date.now(),
      items:selected.map(c=>({id:c.id,name:c.name,repo:c.project,worktree:c.worktree,status:'waiting',steps:[]}))}
    tasks.unshift(task);tasks=tasks.filter((t,i)=>i<20||!t.ended);notify()
    const done=(async()=>{
      await save()
      const index=new Map(task.items.map(item=>[item.id,item]))
      try{
        const result=await executePlan(plan,{...options,report:step=>{
          const item=index.get(step.id);if(!item)return
          item.status='running'
          if(step.ended)item.steps[item.steps.length-1]=step
          else item.steps.push(step)
          if(!step.ended||step.exit)notify()
        },onResult:entry=>{
          const item=index.get(entry.id)
          item.status=entry.status==='succeeded'?'done':entry.status
          item.completed=entry.completed
          item.operations=entry.operations
          item.failure=entry.error&&{code:entry.error.code,hint:entry.recovery,output:entry.error.message}
          item.ended=Date.now();notify();save()
        }})
        return {...result,taskId:task.id}
      }catch(error){
        task.interrupted=true
        for(const item of task.items)if(['waiting','running'].includes(item.status))item.status='interrupted'
        throw error
      }finally{task.ended=Date.now();notify();await save()}
    })()
    return {id:task.id,done}
  }
  notify()
  return {list,run,startPlan,busy:()=>saving>0,get:id=>tasks.find(t=>t.id===id)}
}

module.exports={createTasks,summary}
