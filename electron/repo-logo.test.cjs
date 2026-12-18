const {test}=require('node:test'),assert=require('node:assert/strict')
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os')
const {readLogo,repoLogo}=require('./repo-logo.cjs')
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=','base64')

async function fixture(t){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'branch-logo-'))
  t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:4}))
  const repo=path.join(root,'repo');await fs.mkdir(path.join(repo,'assets'),{recursive:true})
  return {root,repo}
}

test('automatically discovers project logos and falls back to the default',async t=>{
  const {repo}=await fixture(t),item={path:repo}
  assert.equal((await repoLogo(item)).source,'none')
  await fs.writeFile(path.join(repo,'assets','icon.png'),png)
  let logo=await repoLogo(item)
  assert.equal(logo.source,'auto');assert.match(logo.url,/^data:image\/png;base64,/)
  await fs.writeFile(path.join(repo,'logo.svg'),'<svg xmlns="http://www.w3.org/2000/svg"><circle cx="1" cy="1" r="1"/></svg>')
  logo=await repoLogo(item)
  assert.match(logo.url,/^data:image\/svg\+xml;base64,/)
  await fs.writeFile(path.join(repo,'logo.svg'),'<svg><script>alert(1)</script></svg>')
  assert.match((await repoLogo(item)).url,/^data:image\/png;base64,/)
})

test('explicit logos take precedence and missing files fall back without losing the choice',async t=>{
  const {root,repo}=await fixture(t),file=path.join(root,'chosen.png')
  await fs.writeFile(path.join(repo,'assets','logo.png'),png)
  await fs.writeFile(file,png)
  const item={path:repo,logoPath:file}
  assert.equal((await repoLogo(item)).source,'custom')
  await fs.unlink(file)
  const fallback=await repoLogo(item)
  assert.equal(fallback.source,'auto');assert.equal(fallback.customUnavailable,true)
  assert.equal(item.logoPath,file)
})

test('rejects invalid, oversized and externally linked image data',async t=>{
  const {root}=await fixture(t)
  const file=path.join(root,'bad.svg')
  for(const svg of ['<svg><script>alert(1)</script></svg>','<svg><image href="https://example.test/logo.png"/></svg>','<svg><rect style="fill:url(https://example.test/x)"/></svg>']){
    await fs.writeFile(file,svg);await assert.rejects(readLogo(file),/格式无效/)
  }
  await fs.writeFile(file,Buffer.alloc(512*1024+1))
  await assert.rejects(readLogo(file),/512 KB/)
  await fs.writeFile(path.join(root,'fake.png'),'not an image')
  await assert.rejects(readLogo(path.join(root,'fake.png')),/格式无效/)
})

test('automatic discovery does not follow a logo symlink outside the repository',async t=>{
  const {root,repo}=await fixture(t),outside=path.join(root,'outside.png')
  await fs.writeFile(outside,png)
  try{await fs.symlink(outside,path.join(repo,'logo.png'),'file')}catch(error){if(['EPERM','EACCES'].includes(error.code)){t.skip('file symlinks unavailable');return}throw error}
  assert.equal((await repoLogo({path:repo})).source,'none')
})
