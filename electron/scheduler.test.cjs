const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createScheduler } = require('./scheduler.cjs')

test('enabled repositories resume after restart and stopped or legacy repositories stay stopped', async () => {
  const repos = [{ path: 'a', minutes: 5 }, { path: 'b', minutes: 15 }, { path: 'legacy', minutes: 30 }]
  let saved
  const checks = [], timers = [], cleared = []
  const options = { jobs: new Map(), save: async () => { saved = JSON.parse(JSON.stringify(repos)) }, sync: repo => checks.push(repo.path), log: () => {}, notify: () => {}, setTimer: (callback, interval) => { const timer = { callback, interval }; timers.push(timer); return timer }, clearTimer: timer => cleared.push(timer) }
  const scheduler = createScheduler(options)
  await scheduler.toggle(repos[0]); await scheduler.toggle(repos[1]); await scheduler.toggle(repos[1])
  assert.deepEqual(saved.map(repo => repo.enabled), [true, false, undefined])
  assert.equal(cleared.length, 1)
  checks.length = 0
  const restarted = createScheduler({ ...options, jobs: new Map() })
  restarted.restore(saved)
  assert.deepEqual(checks, ['a'])
  assert.equal(restarted.jobFor(saved[0]).running, true)
  assert.equal(restarted.jobFor(saved[1]).running, false)
  assert.equal(restarted.jobFor(saved[2]).running, false)
  assert.equal(timers.at(-1).interval, 5 * 60000)
  timers.at(-1).callback()
  assert.deepEqual(checks, ['a', 'a'])
})

test('a failed save leaves the running state and persisted intention unchanged', async () => {
  const repo = { path: 'a', minutes: 15, enabled: false }
  const scheduler = createScheduler({ jobs: new Map(), save: async () => { throw new Error('磁盘不可写') }, sync: () => { throw new Error('must not run') }, log: () => {}, notify: () => {} })
  await assert.rejects(scheduler.toggle(repo), /无法保存定时同步状态/)
  assert.equal(repo.enabled, false)
  assert.equal(scheduler.jobFor(repo).running, false)
})
