import test from 'node:test'
import assert from 'node:assert/strict'
import { getLatestSyncEntry, getRepoSyncStatus, summarizeSyncStatuses } from './sync-status.ts'

const repo = { path: 'C:/repo/demo', branch: 'main' }

test('workspace actions do not replace the latest sync result', () => {
  const status = getLatestSyncEntry([
    { repo: repo.path, message: '工作区：已处理 1 个文件，失败 1 个。' },
    { repo: repo.path, message: '已同步 main' }
  ], repo.path)
  assert.equal(status.message, '已同步 main')
})

test('derives distinct semantic statuses from job state and sync history', () => {
  const now = Date.parse('2026-12-28T09:30:00+08:00')

  const busy = getRepoSyncStatus(repo, { running: true, busy: true }, [], now)
  assert.equal(busy.tone, 'busy')
  assert.equal(busy.short, '检查中…')

  const backoff = getRepoSyncStatus(
    repo,
    { running: true, failures: 2, nextRetryAt: now + 4 * 60_000 },
    [{ repo: repo.path, message: '同步失败：timeout', time: now - 60_000 }],
    now
  )
  assert.equal(backoff.tone, 'error')
  assert.equal(backoff.short, '退避 4m')

  const diverged = getRepoSyncStatus(
    repo,
    { running: true },
    [{ repo: repo.path, message: '与远程分叉（领先 2 / 落后 5，未自动合并）', time: now }],
    now
  )
  assert.equal(diverged.tone, 'warn')
  assert.equal(diverged.short, '分叉 +2/-5')

  const behind = getRepoSyncStatus(
    repo,
    { running: true },
    [{ repo: repo.path, message: '已拉取，落后 3 个提交（工作区有未提交变更，未自动合并）', time: now }],
    now
  )
  assert.equal(behind.tone, 'warn')
  assert.equal(behind.short, '落后 3')

  const skipped = getRepoSyncStatus(
    repo,
    { running: true },
    [{ repo: repo.path, message: '已跳过：没有可用的同名上游，请选择远程分支。', time: now }],
    now
  )
  assert.equal(skipped.tone, 'warn')
  assert.equal(skipped.short, '已跳过')

  const updated = getRepoSyncStatus(
    repo,
    { running: true },
    [{ repo: repo.path, message: '已快进本地 main（未切换分支，4 个提交）', time: now }],
    now
  )
  assert.equal(updated.tone, 'ok')
  assert.equal(updated.short, '已更新 +4')

  const latest = getRepoSyncStatus(
    repo,
    { running: true },
    [
      { repo: repo.path, message: '分支清理完成：成功 2 项，失败 0 项', time: now },
      { repo: repo.path, message: '已是最新（main @ abc1234）', time: now - 10_000 },
    ],
    now
  )
  assert.equal(latest.tone, 'ok')
  assert.equal(latest.short, '最新')

  const pending = getRepoSyncStatus(repo, { running: true }, [], now)
  assert.equal(pending.tone, 'pending')

  const idle = getRepoSyncStatus(repo, { running: false }, [], now)
  assert.equal(idle.tone, 'idle')
  assert.equal(idle.short, '已停止')
})

test('summarizes sidebar footer by highest urgency', () => {
  assert.equal(summarizeSyncStatuses([]).tone, 'idle')
  assert.equal(summarizeSyncStatuses([{ tone: 'ok' }, { tone: 'pending' }]).tone, 'ok')
  assert.equal(summarizeSyncStatuses([{ tone: 'ok' }, { tone: 'warn' }]).tone, 'warn')
  assert.equal(
    summarizeSyncStatuses([{ tone: 'error' }, { tone: 'warn' }]).text,
    '1 个失败 · 1 个待处理'
  )
  assert.equal(summarizeSyncStatuses([{ tone: 'busy' }, { tone: 'error' }]).tone, 'busy')
})
