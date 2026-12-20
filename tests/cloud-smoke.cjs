const { Miniflare } = require('miniflare')
const { buildSync } = require('esbuild')
const { readFileSync } = require('node:fs')
const { createHash } = require('node:crypto')
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const rootDir = path.resolve(__dirname,'..')
const sha256 = createHash('sha256').update('package').digest('hex')
const release = {product:'client',os:'windows',arch:'x64',version:'1.0.0',sha256,
  url:'https://github.com/owner/client/releases/download/v1/client.exe'}
const script = buildSync({entryPoints:[path.join(rootDir,'server/src/edge.mjs')],write:false,format:'esm',bundle:true}).outputFiles[0].text
const runtime = new Miniflare({
  cf:{country:'CN'},workers:[{
    name:'center',modules:true,script,compatibilityDate:'2026-01-01',
    d1Databases:['DB'],durableObjects:{AUTHORITY:{className:'Authority',useSQLite:true}},
    bindings:{RELEASE_ADMIN_TOKEN:'admin-test'},
    serviceBindings:{ASSETS:request => {
      const path = new URL(request.url).pathname
      const file = path==='/'?'index.html':path==='/admin'?'admin.html':path.slice(1)
      assert.ok(['admin.html','admin.mjs','admin.css','index.html','download.mjs','platform.mjs'].includes(file))
      const type = file.endsWith('mjs')?'text/javascript':file.endsWith('css')?'text/css':'text/html'
      return new Response(readFileSync(path.join(rootDir,'server/public',file)),{headers:{'Content-Type':type+';charset=utf-8'}})
    }},
    outboundService:async request => {
      if (request.url.startsWith('https://api.github.com/repos/')) {
        return Response.json([{tag_name:'v1.0.0',assets:[{name:'client.exe',browser_download_url:release.url,digest:'sha256:'+sha256}]}])
      }
      assert.equal(request.url,'https://challenges.cloudflare.com/turnstile/v0/siteverify')
      const data = new URLSearchParams(await request.text())
      assert.equal(data.get('secret'),'private-site-key')
      return Response.json({success:data.get('response')!=='invalid',hostname:'example.org'})
    }
  }]
})

async function browsers(origin) {
  const { chromium } = require('playwright-core')
  const browser = await chromium.launch({channel:process.env.BROWSER_CHANNEL || 'msedge',headless:true})
  try {
    const page = await browser.newPage()
    const errors = []
    page.on('pageerror',error => errors.push(error.message))
    page.setDefaultTimeout(6000)
    const click = name => page.getByRole('button',{name,exact:true}).click()
    const input = (key,value) => page.locator(`input[name="${key}"]`).fill(value)
    await page.goto(origin+'/admin')
    await input('token','admin-test')
    await click('登录')
    await click('创建产品')
    await input('name','桌面客户端')
    await input('product','client')
    await input('repository','owner/client')
    await click('保存并下发')
    await page.getByText('✓创建产品',{exact:true}).waitFor()
    await click('产品管理')
    await click('读取 GitHub')
    await click('确认登记并上架')
    await page.getByRole('link',{name:'client.exe'}).waitFor()
    await click('下载节点')
    await click('＋ 新增节点')
    await input('name','日本东京 01')
    await input('origin','https://browser.example.org')
    await page.getByLabel('桌面客户端').check()
    await click('保存并下发')
    const credentials = await page.locator('#credentials').inputValue()
    assert.match(credentials,/^CENTER_URL=.+\nNODE_REGISTER_TOKEN=[a-f0-9]{64}\n$/)
    const download = page.waitForEvent('download')
    await click('下载 .env')
    const saved = await download
    assert.match(saved.suggestedFilename(),/^\.?env$/)
    assert.equal(readFileSync(await saved.path(),'utf8'),credentials)
    await click('关闭')
    await page.getByText('日本东京 01').waitFor()
    await page.setViewportSize({width:390,height:844})
    await click('展开导航')
    await click('验证码配置')
    await input('turnstile','site')
    await input('turnstileSecret','private-site-key')
    await click('保存并下发')
    await page.getByPlaceholder('已设置，留空保持不变').waitFor()
    await click('展开导航')
    await click('操作日志')
    await page.getByText('登记版本').waitFor()
    await click('退出登录')
    await page.locator('#login').waitFor()
    await page.goto(origin+'/download?product=client&os=windows&arch=x64')
    await page.locator('#github').waitFor()
    assert.equal(await page.locator('#github').getAttribute('href'),release.url)
    assert.deepEqual(errors,[])
    console.log('Desktop and mobile browser flows passed')
  } finally { await browser.close() }
}

async function run() {
  const db = await runtime.getD1Database('DB')
  for (const file of ['releases.sql','management.sql']) {
    await db.exec(readFileSync(path.join(rootDir,'server/sql',file),'utf8').replace(/\s+/g,' ').replaceAll(';',';\n').trim())
  }
  const endpoint = (await runtime.ready).origin
  if (process.argv.includes('--browser')) return browsers(endpoint)
  const call = (path,body,headers={},method=body?'POST':'GET') => fetch(endpoint+'/api/'+path,{
    method,headers:{'Content-Type':'application/json','CF-Connecting-IP':'192.0.2.1',...headers},body:JSON.stringify(body)
  })
  let revision = 1
  const auth = {Authorization:'Bearer admin-test'}
  if (process.argv.includes('--migration')) {
    const { importSQL,rotateSQL } = await import(pathToFileURL(path.join(rootDir,'server/scripts/maintenance.mjs')).href)
    const instance = '9'.repeat(64)
    const secret = 'legacy-node-token'.repeat(3)
    const headers = {'X-Node-ID':'legacy','X-Node-Instance':instance,Authorization:`Bearer ${secret}`}
    await db.prepare('INSERT INTO download_nodes(node,instance,inventory) VALUES(?,?,?)')
      .bind('legacy',instance,JSON.stringify([{sha256,size:7}])).run()
    await db.prepare('INSERT INTO releases VALUES(?,?,?,?,?,?,?)')
      .bind('client','windows','x64','1.0.0',release.url,sha256,Date.now()).run()
    const sql = await importSQL({GITHUB_REPOSITORY:'owner/client',RELEASE_ADMIN_TOKEN:'admin-test',
      NODE_ORIGINS:{legacy:'https://legacy.example.org'},NODE_TOKENS:{legacy:secret},
      TURNSTILE_SITEKEY:'public',TURNSTILE_SECRET:'private-site-key'})
    await db.exec(sql.trim())
    assert.equal((await call('node/register',{},headers)).status,200)
    assert.equal((await call('node/heartbeat',{files:[{sha256,size:7}]},headers)).status,200)
    assert.deepEqual((await (await call('releases')).json()).mirror.available[sha256],['legacy'])
    assert.equal((await call('node/bootstrap',{},headers)).status,200)
    assert.notEqual((await call('node/register',{},headers)).status,200)
    const config = await db.prepare('SELECT revision,secrets FROM gateway_config').first()
    await db.exec((await rotateSQL(config,'admin-test','next-admin'.repeat(5))).trim())
    assert.equal((await db.prepare('SELECT revision FROM gateway_config').first()).revision,3)
    assert.equal((await db.prepare('SELECT instance FROM download_nodes').first()).instance,instance)
    console.log('Legacy registration, upgrade and key rotation passed on D1')
    return
  }
  async function admin(path,body,method,expected=200) {
    const response = await call('admin/'+path,body,{...auth,'If-Match':String(revision)},method)
    const result = await response.json()
    assert.equal(response.status,expected,`${path}: ${result.error || 'unexpected success'}`)
    if (result.revision) revision = result.revision
    return result
  }
  assert.equal((await call('admin/status')).status,403)
  const login = await call('admin/session',{token:'admin-test'},{Origin:endpoint})
  assert.equal(login.status,200)
  const cookie = login.headers.get('set-cookie')
  assert.match(cookie,/HttpOnly; Secure; SameSite=Strict/)
  const session = {Cookie:cookie.split(';')[0],Origin:endpoint}
  assert.equal((await call('admin/session',undefined,session)).status,200)
  assert.equal((await call('admin/settings',{settings:{}},session)).status,409)
  await db.prepare('UPDATE admin_sessions SET expires=0').run()
  assert.equal((await call('admin/session',undefined,session)).status,403)
  for (let attempt=1;attempt<=9;attempt++) {
    assert.equal((await call('admin/session',{token:'wrong'},{Origin:endpoint})).status,attempt===9?429:403)
  }
  await admin('settings',{settings:{regions:null,proxy:'',turnstile:'public',hostname:'example.org'},turnstileSecret:'private-site-key'})
  assert.ok(!JSON.stringify(await admin('status')).includes('private-site-key'))
  assert.ok(!(await db.prepare('SELECT secrets FROM gateway_config').first()).secrets.includes('private-site-key'))
  assert.equal((await call('admin/settings',{settings:{ttl:500}},{...auth,'If-Match':'1'})).status,409)
  await admin('settings',{settings:{proxy:'0.0.0.0/0'}},'PATCH',400)
  for (const product of ['client','tools']) await admin('products',{product,name:product,repository:'owner/'+product})
  assert.equal((await call('admin/releases',release,auth)).status,200)
  await admin('status')
  await admin('releases',{...release,product:'tools'},'POST',400)
  await admin('releases',{...release,product:'tools',url:release.url.replace('/client/','/tools/'),sha256:'b'.repeat(64)})
  const tokens = {}
  for (const node of ['east','west','third']) {
    const {secret} = await admin('nodes',{node,name:node,origin:`https://${node}.example.org`,products:[node==='third'?'tools':'client']})
    tokens[node] = secret
    assert.equal((await db.prepare('SELECT digest FROM node_config WHERE node=?').bind(node).first()).digest,
      createHash('sha256').update(secret).digest('hex'))
  }
  const headers = {Authorization:'Bearer '+tokens.third,'X-Node-Instance':'a'.repeat(64)}
  const bootstrap = await (await call('node/bootstrap',{},headers)).json()
  assert.deepEqual(bootstrap.files.map(file => file.sha256),['b'.repeat(64)])
  assert.equal((await call('node/bootstrap',{}, {...headers,'X-Node-Instance':'b'.repeat(64)})).status,409)
  await admin('nodes/third',{overrides:{concurrency:4,regions:['JP']}},'PATCH')
  const beat = applied => call('node/heartbeat',{applied,files:[]},headers).then(response => response.json())
  const update = (await beat(bootstrap.config.version)).config
  assert.equal(update.concurrency,4)
  assert.equal((await beat(update.version)).config,undefined)
  const us = path => runtime.dispatchFetch('https://center.example.org'+path,{cf:{country:'US'},redirect:'manual'})
  const foreign = await us('/download?product=client&os=windows&arch=x64')
  assert.equal(foreign.status,302)
  assert.equal(foreign.headers.get('Location'),release.url)
  assert.equal((await us('/github?product=tools&os=windows&arch=x64')).headers.get('Location'),release.url.replace('/client/','/tools/'))
  const tools = {sha256:'b'.repeat(64),size:7}
  await call('node/heartbeat',{applied:update.version,files:[tools]},headers)
  assert.deepEqual((await (await call('releases?product=tools')).json()).mirror.available,{})
  const japan = await runtime.dispatchFetch('https://center.example.org/api/releases?product=tools',{cf:{country:'JP'}})
  assert.deepEqual((await japan.json()).mirror.available[tools.sha256],['third'])
  const downloads = ['east','west'].map(async node => {
    const child = spawn('go',['test','-count=1','-run','^TestCloudNode$','.'],{
      cwd:path.join(rootDir,'node'),windowsHide:true,stdio:'inherit',env:{...process.env,TEST_CENTER:endpoint,TEST_TOKEN:tokens[node],TEST_ID:node}
    })
    assert.equal((await once(child,'exit'))[0],0)
  })
  await Promise.all(downloads)
  assert.equal((await admin('status')).totals.reduce((sum,row) => sum+row.used,0),42)
  const issue = (token,node='west') => call('public/issue?os=windows&arch=x64&version=1.0.0',{node,method:'turnstile',token})
  assert.equal((await issue('invalid')).status,403)
  const first = await (await issue('first')).json()
  assert.match(first.url,/^https:\/\/west\.example\.org\/d\/[a-f0-9]{64}$/)
  assert.deepEqual(await (await issue('first')).json(),first)
  assert.equal((await issue('first','east')).status,409)
  const id = first.url.split('/').pop()
  const west = {Authorization:'Bearer '+tokens.west,'X-Node-Instance':(await db.prepare("SELECT instance FROM download_nodes WHERE node='west'").first()).instance}
  assert.equal((await call('node/claim',{id},west)).status,200)
  const applied = (await admin('status')).nodes.find(row => row.node==='west').desired
  const heartbeat = async confirmed => (await (await call('node/heartbeat',{files:[{sha256,size:7}],confirmed,applied},west)).json()).grants
  assert.equal((await heartbeat([]))[0].id,id)
  assert.deepEqual(await heartbeat([id]),[])
  const record = {id,used:22,lost:0,reason:'exhausted',ended:Date.now()}
  assert.equal((await call('node/settle',record,west)).status,409)
  record.used = 21
  for (let repeat=0;repeat<2;repeat++) assert.equal((await call('node/settle',record,west)).status,200)
  assert.equal((await call('node/settle',{...record,used:20},west)).status,409)
  const race = await Promise.all(Array.from({length:5},(_,index) => issue(`next${index}`,'east')))
  assert.deepEqual(race.map(response => response.status).sort(),[200,200,429,429,429])
  assert.ok(race.find(response => response.status===429).headers.get('Retry-After'))
  await admin('nodes/east',{enabled:false},'PATCH')
  await admin('nodes/east',undefined,'DELETE',409)
  await db.prepare("UPDATE download_grants SET deadline=1 WHERE state='pending'").run()
  const worker = await runtime.getWorker()
  await worker.scheduled({cron:'*/5 * * * *'})
  assert.equal((await db.prepare("SELECT count(*) AS expired FROM download_grants WHERE reason='unused'").first()).expired,2)
  await admin('nodes/east',undefined,'DELETE')
  await admin('nodes/third/rotate-secret',{})
  assert.equal((await call('node/bootstrap',{},headers)).status,403)
  await admin('nodes/third',{enabled:false},'PATCH')
  const rebound = await admin('nodes/third/rebind',{})
  assert.equal((await call('node/bootstrap',{}, {...headers,Authorization:'Bearer '+rebound.secret,'X-Node-Instance':'d'.repeat(64)})).status,200)
  await admin('products/client',{name:'Client',repository:'owner/new',is_default:true},'PUT')
  await admin('releases',{...release,version:'2.0.0'},'POST',400)
  assert.equal((await (await call('releases')).json()).rows[0].url,release.url)
  await admin('releases',{...release,enabled:false},'PATCH')
  assert.deepEqual((await (await call('releases')).json()).rows,[])
  assert.equal((await issue('disabled')).status,404)
  const conflict = await Promise.all([10,12].map(concurrency => call('admin/settings',{settings:{concurrency}},
    {...auth,'If-Match':String(revision)},'PATCH')))
  assert.deepEqual(conflict.map(response => response.status).sort(),[200,409])
  console.log('Worker, D1, Durable Objects and two Go nodes passed')
}

run().finally(() => runtime.dispose())
