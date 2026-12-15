function describeSync(job) {
  if (job.syncing) return '正在检查'
  const message = job.syncResult?.message
  if (!message) return '尚无检查结果'
  if (message.startsWith('已是最新') || message.startsWith('同步成功')) return '已同步至最新'
  if (/工作区/.test(message)) return '工作区有变更，已跳过'
  if (/本地领先/.test(message)) return '本地领先或分叉，已跳过'
  if (/上游/.test(message)) return '未配置可用上游'
  if (/失败/.test(message)) return '检查失败'
  return '已跳过，请查看详情'
}
function trayEntries(repos, jobs, open) {
  const path = require('node:path')
  return repos.map(repo => {
    const job = jobs.get(repo.path) || {}
    const schedule = job.running ? '定时开启' : '定时关闭'
    const details = job.syncResult
      ? `最近检查 ${new Date(job.syncResult.time).toLocaleString('zh-CN', { hour12: false })}：${job.syncResult.message}`
      : '本次运行尚无检查结果'
    return { label: `${path.basename(repo.path)} · ${job.syncing ? '' : '最近：'}${describeSync(job)} · ${schedule}`, submenu: [{ label: repo.path, enabled: false }, { label: details, enabled: false }, { label: '打开主窗口', click: open }] }
  })
}
module.exports = { describeSync, trayEntries }
