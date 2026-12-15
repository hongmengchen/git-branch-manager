const exec = require('node:util').promisify(require('node:child_process').execFile)

// Windows PowerShell can leave Process.FileVersionInfo empty. In particular
// [int]$null is 0, which is also the major version of the legacy scheduler.
const probe = String.raw`
function Get-SyncGeneration($process) {
  try {
    $image = $process.Path
    if (-not $image) { return 'unknown' }
    $info = (Get-Item -LiteralPath $image -ErrorAction Stop).VersionInfo
    if ([string]::IsNullOrWhiteSpace($info.FileVersion) -or $null -eq $info.FileMajorPart) {
      return 'unknown'
    }
    if ($info.FileMajorPart -eq 0) { return 'legacy' }
    return 'current'
  } catch { return 'unknown' }
}
foreach ($candidate in (Get-Process -Name 'Harness Desk','Branch Sync' -ErrorAction SilentlyContinue)) {
  $generation = Get-SyncGeneration $candidate
  if ($generation -eq 'current') { continue }
  $alive = Get-Process -Id $candidate.Id -ErrorAction SilentlyContinue
  if ($alive -and $alive.ProcessName -eq $candidate.ProcessName) {
    Write-Output ($generation + ':' + $candidate.Id)
  }
}
exit 0
`

async function assertNoLegacySync() {
  const {stdout} = await exec('powershell.exe', ['-NoLogo','-NoProfile','-NonInteractive','-Command',probe],
    {windowsHide:true,timeout:10000})
  if (/^legacy:/m.test(stdout)) throw new Error('请先退出旧版 Harness Desk，再执行同步。')
  if (stdout.trim()) {
    const pid = stdout.match(/^unknown:(\d+)/m)?.[1]
    throw new Error('无法确认正在运行的 Harness Desk 或 Branch Sync 版本' +
      (pid ? '（PID ' + pid + '）' : '') + '。为避免并发同步，本次已暂停，请稍后重试。')
  }
}
module.exports = { assertNoLegacySync, probe }
