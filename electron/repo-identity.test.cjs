const test=require('node:test'),assert=require('node:assert/strict')
const {remoteIdentity,maxAge}=require('./repo-identity.cjs')

test('GitHub aliases use verified repository IDs, not URL spelling or similar fork names',async()=>{
  const urls={old:'https://person:private-token@github.com/Old/Name.git',
    renamed:'git@github.com:New/Name.git',same:'https://github.com/new/NAME/',fork:'ssh://git@github.com/other/name.git'}
  let time=1000,calls=0,fail=false
  const lookup=async remote=>{
    calls++
    if(fail)throw Error('secret response')
    return remote.project.toLowerCase()==='other/name'?{id:'902',project:'other/name'}:{id:'901',project:'New/Name'}
  }
  const cache=new Map(),readRemote=async(_,name)=>urls[name]
  const get=name=>remoteIdentity(process.cwd(),name,{cache,lookup,readRemote,now:()=>time})
  const old=await get('old'),renamed=await get('renamed'),same=await get('same'),fork=await get('fork')
  assert.equal(old.identity,renamed.identity)
  assert.equal(renamed.identity,same.identity)
  assert.notEqual(old.identity,fork.identity)
  assert.equal(same.reused,true)
  assert.equal(calls,3)
  assert.doesNotMatch(JSON.stringify([old,renamed,same,fork]),/private-token|person/)
  fail=true;time+=maxAge+1
  const expired=await get('old')
  assert.equal(expired.status,'unknown','expired cache is never used after lookup failure')
  assert.doesNotMatch(JSON.stringify(expired),/secret response|private-token/)
  time=1001
  const fresh=await remoteIdentity(process.cwd(),'renamed',{cache,lookup,readRemote,now:()=>time,fresh:true})
  assert.equal(fresh.status,'unknown','execution can force a fresh verification')
  assert.equal((await get('renamed')).status,'unknown','a failed forced refresh invalidates the prior cache entry')
})
