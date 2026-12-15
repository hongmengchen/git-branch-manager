const test = require('node:test')
const assert = require('node:assert/strict')
const {execFileSync} = require('node:child_process')
const {probe} = require('./legacy-sync.cjs')

test('Windows PowerShell checks file metadata and separates unreadable from exited', {skip:process.platform!=='win32'}, () => {
  const run = script => execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,encoding:'utf8'}).trim()
  const fn = probe.slice(0,probe.indexOf('foreach'))
  assert.equal(run(fn + 'Get-SyncGeneration (Get-Process -Id $PID)'),'current')
  assert.equal(run(fn + 'Get-SyncGeneration ([pscustomobject]@{ Path=$null })'),'unknown')
  assert.equal(run(fn + 'Get-SyncGeneration ([pscustomobject]@{ Path=$PSHOME })'),'unknown')
  const gone = probe.replace(/foreach .*?\{/,'foreach ($candidate in @([pscustomobject]@{Id=2147483647;Path=$null})) {')
  assert.equal(run(gone),'')
})
