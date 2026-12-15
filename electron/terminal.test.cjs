const test=require('node:test'),assert=require('node:assert/strict')
const {query}=require('../cli.cjs')
test('terminal Git queries do not restore timers, writes require confirmation',async()=>{
 const project=process.cwd(),calls=[]
 const call=async(...args)=>{
  calls.push(args)
  if(args[0]==='initial')return {config:{repos:[{path:project}]},state:{jobs:{}}}
  return {message:'ok'}
 }
 await assert.rejects(query(call,'add',{project}))
 await assert.rejects(query(call,'sync',{project}))
 assert.equal(calls.length,0)
 await query(call,'changes',{project})
 assert.deepEqual(calls,[['initial','terminal'],['terminal-query',project,'changes']])
 await query(call,'sync',{project,yes:true})
 assert.deepEqual(calls.at(-1),['terminal-sync',project])
})
