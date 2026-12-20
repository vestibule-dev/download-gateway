const { Miniflare } = require('miniflare')
const { buildSync } = require('esbuild')
const { readFileSync } = require('node:fs')
const { createHash } = require('node:crypto')
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { once } = require('node:events')

const token = 'test-node-only-'.repeat(3)
const sha256 = createHash('sha256').update('package').digest('hex')
const release = {product:'client',os:'windows',arch:'x64',version:'1.0.0',sha256,
  url:'https://github.com/owner/client/releases/download/v1/client.exe'}
const script = buildSync({entryPoints:['edge.mjs'],write:false,format:'esm',bundle:true}).outputFiles[0].text
const runtime = new Miniflare({
  cf:{country:'CN'},workers:[{
  name:'center',modules:true,script,compatibilityDate:'2026-01-01',
  d1Databases:['DB'],durableObjects:{AUTHORITY:{className:'Authority',useSQLite:true}},
  bindings:{
    GITHUB_REPOSITORY:'owner/client',RELEASE_ADMIN_TOKEN:'admin',
    NODE_ORIGINS:JSON.stringify({east:'https://east.example.org',west:'https://west.example.org'}),
    NODE_TOKENS:JSON.stringify({east:token,west:token+'west'}),
    NODE_CN_ONLY:'false',TURNSTILE_SECRET:'secret',TURNSTILE_SITEKEY:'public'
  },
  outboundService:async request => {
    assert.equal(request.url,'https://challenges.cloudflare.com/turnstile/v0/siteverify')
    return Response.json({success:new URLSearchParams(await request.text()).get('response')!=='invalid'})
  }
}]})

async function run() {
  const db = await runtime.getD1Database('DB')
  await db.exec(readFileSync('releases.sql','utf8').replace(/\s+/g,' ').replaceAll(';',';\n').trim())
  const call = (path,body,headers={}) => runtime.dispatchFetch('https://center.example.org/api/'+path,{
    method:body?'POST':'GET',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)
  })
  const admin = {Authorization:'Bearer admin'}
  assert.equal((await call('admin/releases',release,admin)).status,200)
  assert.equal((await call('admin/status')).status,403)
  const endpoint = (await runtime.ready).origin
  const child = spawn('go',['test','-count=1','-run','^TestCloudNode$','.'],{
    windowsHide:true,stdio:'inherit',env:{...process.env,TEST_CENTER:endpoint,TEST_TOKEN:token}
  })
  assert.equal((await once(child,'exit'))[0],0)
}

async function contracts() {
  const db = await runtime.getD1Database('DB')
  const endpoint = (await runtime.ready).origin
  const call = (path,body,headers={}) => fetch(endpoint+'/api/'+path,{
    method:body?'POST':'GET',headers:{'Content-Type':'application/json','CF-Connecting-IP':'192.0.2.1',...headers},body:JSON.stringify(body)
  })
  const admin = {Authorization:'Bearer admin'}
  const status = await (await call('admin/status',undefined,admin)).json()
  assert.equal(status.totals[0].used,21)
  const headers = {'X-Node-ID':'west','X-Node-Instance':'a'.repeat(64),Authorization:'Bearer '+token+'west'}
  assert.equal((await call('node/register',{}, {...headers,Authorization:`Bearer ${token}`})).status,403)
  assert.equal((await call('node/register',{},headers)).status,200)
  assert.equal((await call('node/register',{}, {...headers,'X-Node-Instance':'b'.repeat(64)})).status,409)
  assert.equal((await call('node/heartbeat',{files:[{sha256,size:7}]},headers)).status,200)
  const issue = (token,node='west') => call('public/issue?os=windows&arch=x64&version=1.0.0',{node,method:'turnstile',token})
  assert.equal((await issue('invalid')).status,403)
  const first = await (await issue('first')).json()
  assert.match(first.url,/^https:\/\/west\.example\.org\/d\/[a-f0-9]{64}$/)
  assert.deepEqual(await (await issue('first')).json(),first)
  assert.equal((await issue('first','east')).status,409)
  const id = first.url.split('/').pop()
  assert.equal((await call('node/claim',{id},headers)).status,200)
  const heartbeat = async confirmed => (await (await call('node/heartbeat',{files:[{sha256,size:7}],confirmed},headers)).json()).grants
  assert.equal((await heartbeat([]))[0].id,id)
  assert.deepEqual(await heartbeat([id]),[])
  const record = {id,used:22,lost:0,reason:'exhausted',ended:Date.now()}
  assert.equal((await call('node/settle',record,headers)).status,409)
  record.used = 21
  for (let repeat=0;repeat<2;repeat++) assert.equal((await call('node/settle',record,headers)).status,200)
  assert.equal((await call('node/settle',{...record,used:20},headers)).status,409)
  const race = await Promise.all(Array.from({length:5},(_,index) => issue(`next${index}`,index%2?'west':'east')))
  assert.deepEqual(race.map(response => response.status).sort(),[200,200,200,429,429])
  assert.ok(race.find(response => response.status===429).headers.get('Retry-After'))
  await db.prepare("UPDATE download_grants SET deadline=1 WHERE state='pending'").run()
  const worker = await runtime.getWorker()
  await worker.scheduled({cron:'*/5 * * * *'})
  assert.equal((await db.prepare("SELECT count(*) AS expired FROM download_grants WHERE reason='unused'").first()).expired,3)
  assert.equal((await call('admin/nodes',{node:'west',enabled:false},admin)).status,200)
  assert.equal((await issue('disabled')).status,403)
  await db.prepare("UPDATE download_nodes SET seen=0 WHERE node='east'").run()
  assert.deepEqual((await (await call('releases')).json()).mirror.available,{})
  console.log('Worker, D1, Durable Objects and Go integration passed')
}

run().then(contracts).finally(() => runtime.dispose())
