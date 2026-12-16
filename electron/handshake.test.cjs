const test=require('node:test')
const assert=require('node:assert/strict')
const net=require('node:net'),path=require('node:path'),os=require('node:os')
const fs=require('node:fs/promises')
const {randomUUID}=require('node:crypto')
const {connect}=require('../runtime/service.cjs')

test('only the service handshake is retried, not an operation whose outcome is unknown',async t=>{
  const cache=await fs.mkdtemp(path.join(os.tmpdir(),'branch-handshake-'))
  const token=randomUUID()
  const pipe=process.platform==='win32'?'\\\\.\\pipe\\hmck-'+token:path.join(cache,'worker.sock')
  await fs.writeFile(path.join(cache,'endpoint'),token)
  const calls=[],errors=[]
  const server=net.createServer(socket=>{
    socket.on('error',()=>socket.destroy())
    require('node:readline').createInterface({input:socket}).on('error',()=>socket.destroy()).on('line',line=>{
      const {method,id}=JSON.parse(line)
      calls.push(method)
      if(calls.length===2)socket.write(JSON.stringify({id,value:'test'})+'\n')
      else socket.destroy()
    })
  })
  t.after(async()=>{
    server.close()
    await fs.rm(cache,{recursive:true,force:true})
  })
  await new Promise((resolve,reject)=>server.once('error',reject).listen(pipe,resolve))
  const client=await connect({cache,manifest:{version:'test'},failed:e=>errors.push(e)})
  assert.deepEqual(errors,[])
  await assert.rejects(client.call('example'),/退出/)
  client.close()
  assert.deepEqual(calls,['$hello','$hello','example'])
  assert.equal(errors.length,1)
})
