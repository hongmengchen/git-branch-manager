const fs = require('node:fs/promises')
const path = require('node:path')
const { spawn } = require('node:child_process')

async function openProject(folder, target, options = {}) {
  if (typeof folder !== 'string' || !path.isAbsolute(folder) || folder.includes('\0')) throw Error('项目目录无效。')
  if (process.platform === 'win32' && !/^(?:[a-z]:[\\/]|\\\\)/i.test(folder)) throw Error('非本机目录无法在 Windows 中打开。')
  if (!['files', 'terminal', 'vscode'].includes(target)) throw Error('不支持此打开方式。')
  let dir
  try { dir = await fs.realpath(folder); if (!(await fs.stat(dir)).isDirectory()) throw Error() }
  catch { throw Error('项目目录不存在或不可访问。') }
  const launch = options.spawn || spawn
  function start(command, args) {
    return new Promise((resolve, reject) => {
      const child = launch(command, args, { cwd: dir, detached: true, stdio: 'ignore', windowsHide: false, shell: false })
      child.once('error', reject)
      child.once('spawn', () => { child.unref(); resolve() })
    })
  }
  if (process.platform !== 'win32') throw Error('此功能目前支持 Windows。')
  if (target === 'files') {
    try { return await start('explorer.exe', [dir]) } catch { throw Error('无法启动文件管理器。') }
  }
  if (target === 'terminal') {
    try { return await start('wt.exe', ['-d', dir]) }
    catch { try { return await start('powershell.exe', ['-NoExit']) } catch { throw Error('无法启动终端。') } }
  }
  const candidates = [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code', 'Code.exe'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Microsoft VS Code', 'Code.exe'),
    ...(process.env.PATH || '').split(path.delimiter).map(p => path.resolve(p, '..', 'Code.exe'))
  ].filter(Boolean)
  for (const executable of candidates) {
    try { await fs.access(executable) } catch { continue }
    try { return await start(executable, [dir]) } catch { throw Error('无法启动 VS Code，请检查安装。') }
  }
  throw Error('未找到 VS Code，请安装 VS Code 后重试。')
}
module.exports = { openProject }
