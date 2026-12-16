const fs = require('node:fs')
const path = require('node:path')
const net = require('node:net')
const readline = require('node:readline')
const {spawn} = require('node:child_process')
const {randomUUID} = require('node:crypto')
const {setTimeout: delay} = require('node:timers/promises')

function openPipe(pipe) {
  return new Promise((resolve,reject) => {
    const client = net.connect(pipe)
    client.once('connect',() => resolve(client))
    client.once('error',reject)
  })
}

async function connect(options, retries=2) {
  const {root, manifest, dir, cache, legacy, worker, native, event, failed}=options
  fs.mkdirSync(cache,{recursive:true})
  const key = path.join(cache,'endpoint')
  try { fs.writeFileSync(key, randomUUID(), {flag:'wx', mode:0o600}) }
  catch (err) { if (err.code !== 'EEXIST') throw err }
  const token = fs.readFileSync(key,'utf8')
  if (!/^[a-f0-9-]{36}$/.test(token)) throw new Error('后台服务标识无效')
  const pipe = process.platform === 'win32' ? '\\\\.\\pipe\\hmck-' + token : path.join(cache,'worker.sock')
  let client
  for (let i=0; i<60; i++) {
    try { client = await openPipe(pipe); break }
    catch {
      if (i===0) {
        const child = spawn(process.execPath,[worker,pipe,root,dir,cache,legacy],{
          env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,detached:true,stdio:'ignore'
        })
        child.on('error',() => {})
        child.unref()
      }
      await delay(100)
    }
  }
  if (!client) throw new Error('无法连接后台服务，请重试')
  const pending = new Map()
  let closed = false, connected=false
  function send(data) { if (!client.destroyed) client.write(JSON.stringify(data)+'\n') }
  client.on('error',() => client.destroy())
  client.on('close',() => {
    for(const item of pending.values()) item.reject(new Error('后台服务已退出'))
    pending.clear()
    if (connected && !closed) failed('后台服务已退出')
  })
  readline.createInterface({input:client}).on('error',()=>client.destroy()).on('line', async line => {
    try {
      const msg = JSON.parse(line)
      if (msg.action) {
        try { send({id:msg.id,value:await native(msg.action,msg.value)}) }
        catch (err) { send({id:msg.id,error:err.message}) }
      } else if (msg.event) event(msg.event,msg.value)
      else {
        const item = pending.get(msg.id)
        if (!item) return
        pending.delete(msg.id)
        if (msg.error) item.reject(new Error(msg.error))
        else item.resolve(msg.value)
      }
    } catch { client.destroy() }
  })
  function call(method,...args) {
    if (closed || client.destroyed) return Promise.reject(new Error('服务已停止'))
    return new Promise((resolve,reject) => {
      const id=randomUUID()
      pending.set(id,{resolve,reject})
      send({id,method,args,protocol:1})
    })
  }
  function close() { closed=true; client.destroy() }
  // A worker can exit between a successful pipe connection and its handshake.
  // Retry only the handshake. Never replay caller operations.
  let version
  try { version=await call('$hello') }
  catch(err) {
    close()
    if (!retries) throw err
    await delay(100)
    return connect(options,retries-1)
  }
  if (version!==manifest.version) {
    close()
    throw new Error('另一窗口正在使用不同版本，请退出该工具后重试')
  }
  connected=true
  return {call, close, pending}
}
module.exports={connect}
