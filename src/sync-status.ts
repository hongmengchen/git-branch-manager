import type { History, Job, Repository } from '../v2/api/client.ts'
const NON_SYNC_PREFIXES = ['工作区：', '分支清理完成', '已将 ', '已切换', '已移除']

function isSyncMessage(message?: string) {
  if (!message || typeof message !== 'string') return false
  return !NON_SYNC_PREFIXES.some((prefix) => message.startsWith(prefix))
}

function formatShortTime(timestamp?: number) {
  if (!timestamp || !Number.isFinite(timestamp)) return ''
  return new Date(timestamp).toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

export function getLatestSyncEntry(history: History[], repoPath: string) {
  if (!Array.isArray(history)) return null
  return history.find((item) => item?.repo === repoPath && isSyncMessage(item?.message)) || null
}

/**
 * Derive a semantic, human-readable sync status for a sidebar workspace item.
 * tones: 'busy' | 'error' | 'warn' | 'ok' | 'pending' | 'idle'
 */
export function getRepoSyncStatus(repo: Repository, job: Job = {}, history: History[] = [], now = Date.now()) {
  const branch = repo?.branch || ''
  const latest = getLatestSyncEntry(history, repo?.path)
  const msg = latest?.message || ''
  const stamp = formatShortTime(job.lastChecked || latest?.time)

  if (job.busy) {
    return {
      tone: 'busy',
      label: '检查中',
      short: '检查中…',
      branch,
      stamp,
      detail: '正在检查远端并尝试快进更新',
    }
  }

  if ((job.failures && job.failures > 0) || msg.includes('失败')) {
    const backingOff = Boolean(job.nextRetryAt && job.nextRetryAt > now)
    const retryMins = backingOff ? Math.max(1, Math.ceil(((job.nextRetryAt ?? now) - now) / 60_000)) : 0
    return {
      tone: 'error',
      label: backingOff ? `失败 · ${retryMins}m 后重试` : '同步失败',
      short: backingOff ? `退避 ${retryMins}m` : '失败',
      branch,
      stamp,
      detail: msg || (backingOff ? `连续失败 ${job.failures} 次，等待自动重试` : '最近一次同步失败'),
    }
  }

  if (msg.includes('分叉')) {
    const countMatch = msg.match(/领先\s*(\d+)\s*\/\s*落后\s*(\d+)/)
    const short = countMatch ? `分叉 +${countMatch[1]}/-${countMatch[2]}` : '已分叉'
    return {
      tone: 'warn',
      label: short,
      short,
      branch,
      stamp,
      detail: msg,
    }
  }

  if (msg.includes('落后') || msg.includes('未自动合并')) {
    const behindMatch = msg.match(/落后\s*(\d+)/)
    const short = behindMatch ? `落后 ${behindMatch[1]}` : '未合并'
    return {
      tone: 'warn',
      label: behindMatch ? `落后 ${behindMatch[1]} 提交` : '落后未合并',
      short,
      branch,
      stamp,
      detail: msg,
    }
  }

  if (msg.includes('已跳过')) {
    return {
      tone: 'warn',
      label: '已跳过',
      short: '已跳过',
      branch,
      stamp,
      detail: msg,
    }
  }

  if (msg.includes('已快进') || msg.includes('已更新')) {
    const behindMatch = msg.match(/(\d+)\s*个提交/)
    const short = behindMatch ? `已更新 +${behindMatch[1]}` : '已更新'
    return {
      tone: 'ok',
      label: short,
      short,
      branch,
      stamp,
      detail: msg,
    }
  }

  if (msg.includes('已是最新')) {
    return {
      tone: 'ok',
      label: '已是最新',
      short: '最新',
      branch,
      stamp,
      detail: msg,
    }
  }

  if (job.running) {
    return {
      tone: 'pending',
      label: '待首次检查',
      short: '待检查',
      branch,
      stamp,
      detail: '定时同步已开启，等待首次检查',
    }
  }

  return {
    tone: 'idle',
    label: '未启动',
    short: '已停止',
    branch,
    stamp,
    detail: '定时同步已停止',
  }
}

export function summarizeSyncStatuses(statuses: ReturnType<typeof getRepoSyncStatus>[]) {
  let error = 0
  let warn = 0
  let busy = 0
  let ok = 0
  let active = 0
  for (const s of statuses) {
    if (s.tone === 'error') error++
    else if (s.tone === 'warn') warn++
    else if (s.tone === 'busy') busy++
    else if (s.tone === 'ok') ok++
    if (s.tone !== 'idle') active++
  }
  if (busy > 0) return { tone: 'busy', text: `${busy} 个主工作区检查中` }
  if (error > 0) {
    return {
      tone: 'error',
      text: warn > 0 ? `${error} 个失败 · ${warn} 个待处理` : `${error} 个主工作区同步失败`,
    }
  }
  if (warn > 0) return { tone: 'warn', text: `${warn} 个主工作区待处理` }
  if (active > 0 || ok > 0) {
    const running = active || ok
    return { tone: 'ok', text: `${running} 个主工作区正常同步` }
  }
  return { tone: 'idle', text: '定时同步已停止' }
}
