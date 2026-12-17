const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const { openProject } = require('./open-project.cjs')

test('opens existing directories with argument arrays and rejects invalid paths', {skip: process.platform !== 'win32'}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'open project 中文 '))
  t.after(() => fs.rm(dir, {recursive:true,force:true}))
  const calls=[]
  const spawn=(exe,args,options)=>{
    calls.push({exe,args,options})
    const child=new EventEmitter(); child.unref=()=>{}
    process.nextTick(()=>child.emit('spawn'))
    return child
  }
  await openProject(dir,'files',{spawn})
  await openProject(dir,'terminal',{spawn})
  assert.equal(calls[0].exe,'explorer.exe')
  assert.deepEqual(calls[0].args,[await fs.realpath(dir)])
  assert.deepEqual(calls[1].args,['-d',await fs.realpath(dir)])
  assert.equal(calls[1].options.cwd,await fs.realpath(dir))
  assert.equal(calls[1].options.shell,false)
  const previousLocal=process.env.LOCALAPPDATA, previousPath=process.env.PATH, previousProgramFiles=process.env.ProgramFiles
  const code=path.join(dir,'Programs','Microsoft VS Code','Code.exe')
  await fs.mkdir(path.dirname(code),{recursive:true});await fs.writeFile(code,'')
  try {
    process.env.LOCALAPPDATA=dir;process.env.PATH='';process.env.ProgramFiles=dir
    await openProject(dir,'vscode',{spawn})
    assert.equal(calls[2].exe,code)
    assert.deepEqual(calls[2].args,[await fs.realpath(dir)])
    await fs.unlink(code)
    await assert.rejects(openProject(dir,'vscode',{spawn}),/未找到 VS Code/)
  } finally {
    process.env.LOCALAPPDATA=previousLocal;process.env.PATH=previousPath;process.env.ProgramFiles=previousProgramFiles
  }
  await assert.rejects(openProject(path.join(dir,'missing'),'files',{spawn}),/不存在/)
  await assert.rejects(openProject(dir,'other',{spawn}),/不支持/)
})
