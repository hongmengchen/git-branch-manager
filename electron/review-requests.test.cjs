const {test}=require('node:test')
const assert=require('node:assert/strict')
const {parseRemote,listRemote,requestUrl}=require('./review-requests.cjs')

test('parses GitHub and nested self-hosted GitLab remotes without exposing credentials',()=>{
 assert.deepEqual(parseRemote('git@github.com:owner/repo.git'),{host:'github.com',project:'owner/repo',provider:'github'})
 const remote=parseRemote('ssh://git@git.example.test:2222/team/sub/repo.git')
 assert.equal(remote.project,'team/sub/repo');assert.equal(remote.host,'git.example.test:2222')
 assert.equal(requestUrl(remote,7),'https://git.example.test:2222/team/sub/repo/-/merge_requests/7')
 for(const value of ['file:///tmp/repo','https://user:secret@example.test/x/y','https://example.test/a/%2e%2e/b','https://github.com/a/b/c','git@host:a/../x'])assert.equal(parseRemote(value),null)
 assert.equal(requestUrl(remote,-1),null)
})
test('maps paginated GitHub and GitLab results and uses authenticated read-only APIs',async()=>{
 let command
 const github=await listRemote(parseRemote('https://github.com/a/b.git'),async(...args)=>{command=args;return {stdout:JSON.stringify([[{number:3,title:'done',state:'closed',merged_at:'2020',user:{login:'alice'},head:{ref:'one'},base:{ref:'main'}}],[{number:4,title:'draft',state:'open',draft:true}]])}})
 assert.equal(github.items.length,2);assert.equal(github.items[0].state,'merged');assert.equal(github.items[1].draft,true)
 assert(command[1].includes('--paginate'));assert(command[1].includes('--slurp'))
 const gitlab=await listRemote(parseRemote('git@git.example.test:team/sub/repo.git'),async(...args)=>{command=args;return {stdout:JSON.stringify({iid:5,title:'fix',state:'opened',author:{username:'bob'},source_branch:'x',target_branch:'main'})+'\n'}})
 assert.equal(gitlab.items[0].state,'open');assert.equal(gitlab.items[0].author,'bob')
 assert(command[1].includes('--paginate'));assert(command[1].some(x=>x.includes('team%2Fsub%2Frepo')))
})
test('reports errors without exposing response details or tokens',async()=>{
 const result=await listRemote(parseRemote('git@github.com:a/b.git'),async()=>{throw Object.assign(Error('x'),{stderr:'HTTP 403 token secret-value'})})
 assert.match(result.error,/认证失败/);assert.doesNotMatch(result.error,/secret-value/)
})
