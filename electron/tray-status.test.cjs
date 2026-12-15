const { test } = require('node:test')
const assert = require('node:assert/strict')
const { describeSync, trayEntries } = require('./tray-status.cjs')
test('tray shows check outcome independently from scheduling and other activity', () => {
  for (const [message, expected] of [
    ['已是最新：main 与 origin/main 一致。', '已同步至最新'],
    ['同步成功：main 更新。', '已同步至最新'],
    ['已跳过：工作区有未提交或未跟踪的文件。', '工作区有变更，已跳过'],
    ['已跳过：本地领先 2 个提交，落后 1 个提交。', '本地领先或分叉，已跳过'],
    ['同步失败：网络错误', '检查失败']
  ]) assert.equal(describeSync({ syncResult: { message } }), expected)
  const job = { running: false, message: '定时同步已停止。', syncResult: { message: '已是最新：main 一致。', time: '2026-01-01T00:00:00Z' } }
  assert.match(trayEntries([{ path: 'repo' }], new Map([['repo', job]]), () => {})[0].label, /已同步至最新.*定时关闭/)
  assert.equal(describeSync({ ...job, syncing: true }), '正在检查')
  assert.equal(describeSync({}), '尚无检查结果')
})
