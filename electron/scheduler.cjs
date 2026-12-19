function createScheduler({ jobs, save, sync, log, notify, setTimer = setInterval, clearTimer = clearInterval }) {
  const invalidInterval = '检查间隔无效，已暂停定时同步。请设置 1–1440 分钟。'
  function validInterval(value) {
    // Legacy settings can store minutes as a decimal string. Node treats
    // invalid and overflowing interval delays as one millisecond.
    if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value)
    return Number.isInteger(value) && value >= 1 && value <= 1440
  }
  function jobFor(repo) {
    if (!jobs.has(repo.path)) jobs.set(repo.path, { running: false, busy: false })
    return jobs.get(repo.path)
  }
  function start(repo, restored = false) {
    const job = jobFor(repo)
    if (job.running) return
    job.running = true
    // A timer callback can already be queued when stop, restart or dispose runs.
    const current = () => job.running && job.timer === timer && !job.pending && repo.enabled === true
    const tick = () => { if (current()) return sync(repo, current) }
    const timer = job.timer = setTimer(tick, repo.minutes * 60000)
    log(repo, restored ? `已恢复定时同步，每 ${repo.minutes} 分钟检查。` : `定时同步已启动，每 ${repo.minutes} 分钟检查。`)
    tick()
  }
  async function toggle(repo) {
    const job = jobFor(repo)
    if (job.pending) throw new Error('正在保存状态，请稍候。')
    if (!job.running && job.busy) throw new Error('请等待当前检查结束。')
    if (!job.running && !validInterval(repo.minutes)) throw new Error(invalidInterval)
    job.pending = true
    const previous = repo.enabled
    repo.enabled = !job.running
    try { await save() } catch (error) { repo.enabled = previous; throw new Error('无法保存定时同步状态：' + error.message) } finally { job.pending = false }
    if (repo.enabled) start(repo)
    else { clearTimer(job.timer); job.running = false; notify(); log(repo, '定时同步已停止。') }
  }
  function restore(repos) {
    for (const repo of repos) {
      if (repo.enabled !== true || jobFor(repo).pending) continue
      if (!validInterval(repo.minutes)) log(repo, invalidInterval)
      else start(repo, true)
    }
  }
  return { jobFor, toggle, restore }
}
module.exports = { createScheduler }
