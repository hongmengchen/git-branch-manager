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
// Do not start a v1 worker to query its status. The per-user endpoint file
// survives normal shutdown, so its presence alone is not evidence of activity.
async function assertV1Offline(cache) {
  const path = require('node:path')
  const fs = require('node:fs/promises')
  const base = process.env.LOCALAPPDATA || process.env.XDG_CONFIG_HOME || path.join(require('node:os').homedir(),'.config')
  cache ??= path.join(base,'hmck','git-branch-manager')
  const unknown = () => Error('无法核实旧版 Git 后台状态，已暂停同步。请检查旧版服务后重试。')
  let pipe = path.join(cache,'worker.sock')
  if (process.platform==='win32') {
    const file = path.join(cache,'endpoint')
    try {
      const stat = await fs.lstat(file)
      if (!stat.isFile() || stat.size!==36) throw unknown()
      const token = await fs.readFile(file,'utf8')
      if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(token)) throw unknown()
      pipe = String.raw`\\.\pipe\hmck-` + token
    } catch (error) {
      if (error.code==='ENOENT') return
      throw unknown()
    }
  }
  await new Promise((resolve,reject)=>{
    const socket = require('node:net').connect(pipe)
    socket.setTimeout(1500,()=>{socket.destroy();reject(unknown())})
    socket.once('connect',()=>{
      socket.destroy()
      reject(Error('旧版 Git 后台仍在运行，已暂停同步。请先停止旧版定时同步并退出旧版工具。'))
    })
    socket.once('error',error=>{
      if (['ENOENT','ECONNREFUSED'].includes(error.code)) resolve()
      else reject(unknown())
    })
  })
}
module.exports = { assertNoLegacySync, assertV1Offline, probe }
