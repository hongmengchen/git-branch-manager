import {ListChecks} from 'lucide-react'

type Task = {
 id:string; repo:string; processed:number; total:number; interrupted?:boolean
 ended?:number; failed:number; skipped:number; current?:{name:string}
}
export const leaf = (path:string) => path?.split(/[\\/]/).filter(Boolean).at(-1) || path
export const time = (ms:number) => new Date(ms).toLocaleTimeString('zh-CN', {hour12:false})
export const status = {waiting:'排队中', running:'进行中', done:'已完成', failed:'失败', skipped:'已跳过', interrupted:'状态待核对'}
export const summary = (t:Task) => t.interrupted ? '已中断' : !t.ended ? '清理中' : t.failed ? t.failed+' 项失败' : t.skipped ? t.skipped+' 项已跳过' : '清理完成'
export const percent = (task:Task) => task.total>0 ? Math.max(0,Math.min(100, Math.round(100 * task.processed / task.total))) : 0

export function Progress({task}:{task:Task}) {
  return <div className="task-meter" role="progressbar" aria-label="已处理" aria-valuemax={task.total} aria-valuemin={0} aria-valuenow={task.processed}>
    <i style={{width:percent(task)+'%'}}/>
  </div>
}

export function TaskDock({tasks,open}:{tasks:Task[];open:(id:string)=>void}) {
  if(!tasks.length)return null
  const active=tasks.filter(t=>!t.ended)
  const task=active[0]||tasks[0]
  return <button className="task-dock" onClick={()=>open(task.id)} aria-label="查看清理任务">
    <span><ListChecks size={15}/>{active.length>1?active.length+' 个清理任务':summary(task)}<b>{task.processed}/{task.total}</b></span>
    {!task.ended && <Progress task={task}/>}
    <small>{leaf(task.repo)} · {task.current?.name||'查看记录'}</small>
  </button>
}
