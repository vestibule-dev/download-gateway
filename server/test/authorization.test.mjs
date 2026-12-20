import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { Authority,gateway } from '../src/authorization.mjs'
import { readConfig,seal } from '../src/config.mjs'

async function setup(context) {
  const sqlite = new DatabaseSync(':memory:')
  context.after(() => sqlite.close())
  for (const file of ['releases.sql','management.sql']) {
    sqlite.exec(readFileSync(new URL('../sql/'+file,import.meta.url),'utf8'))
  }
  const sha256 = 'a'.repeat(64)
  const row = {product:'client',os:'windows',arch:'x64',version:'1.0.0',sha256,
    url:'https://github.com/owner/client/releases/download/v1/client.exe'}
  sqlite.prepare('INSERT INTO products VALUES(?,?,?,?,?)').run('client','客户端','owner/client',1,1)
  sqlite.prepare('INSERT INTO releases VALUES(?,?,?,?,?,?,?)')
    .run(row.product,row.os,row.arch,row.version,row.url,sha256,Date.now())
  const settings = {ipLimit:false,turnstile:'turnstile-key',hcaptcha:'hcaptcha-key'}
  const secret = await seal('test-admin',{turnstile:'private',hcaptcha:'private'})
  sqlite.prepare('UPDATE gateway_config SET settings=?,secrets=?').run(JSON.stringify(settings),secret)
  for (const [node,name] of [['east','华东节点'],['west','西部节点'],['foreign','日本节点'],
    ['offline','离线节点'],['unsynced','未同步节点'],['disabled','停用节点'],['deleted','删除节点'],['other','其他产品']]) {
    sqlite.prepare('INSERT INTO download_nodes(node,instance,seen,inventory,enabled) VALUES(?,?,?,?,?)')
      .run(node,'instance-'+node,node==='offline'?0:Date.now(),JSON.stringify([{sha256,size:7}]),node==='disabled'?0:1)
    sqlite.prepare('INSERT INTO node_config(node,name,origin,overrides,desired,applied,deleted) VALUES(?,?,?,?,?,?,?)')
      .run(node,name,`https://${node}.example.org`,JSON.stringify(node==='foreign'?{regions:['JP']}:{regions:['CN']}),
        1,node==='unsynced'?0:1,node==='deleted'?Date.now():null)
    if (node!=='other') sqlite.prepare('INSERT INTO node_products VALUES(?,?)').run(node,'client')
  }
  const db = {
    prepare(sql) {
      const statement = sqlite.prepare(sql)
      const bound = parameters => ({
        bind(...values) { return bound(values) },
        async first() { return statement.get(...parameters) ?? null },
        async all() { return {results:statement.all(...parameters)} }
      })
      return bound([])
    }
  }
  const env = {DB:db,RELEASE_ADMIN_TOKEN:'test-admin'}
  return {sqlite,row,env,authority:new Authority({},env)}
}

test('catalog exposes display names and only eligible regional inventory',async context => {
  const {sqlite,row,env} = await setup(context)
  const catalog = await gateway(env,await readConfig(env.DB),'CN').catalog([row])
  assert.deepEqual(catalog.available[row.sha256],['east','west'])
  assert.deepEqual({...catalog.nodeNames},{east:'华东节点',west:'西部节点'})
  assert.deepEqual(Object.keys(catalog.keys),['turnstile','hcaptcha'])
  sqlite.prepare('UPDATE gateway_config SET settings=?')
    .run(JSON.stringify({regions:null,turnstile:'turnstile-key',hcaptcha:'hcaptcha-key',captchaPriority:['hcaptcha','turnstile']}))
  const japan = await gateway(env,await readConfig(env.DB),'JP').catalog([row])
  assert.deepEqual(japan.available[row.sha256],['foreign'])
  assert.deepEqual(Object.keys(japan.keys),['hcaptcha','turnstile'])
})

test('random allocation can select every candidate and retries keep the same authorization',async context => {
  const {sqlite,row,authority} = await setup(context)
  const input = {client:'test-client',node:'',candidates:['east','west'],filename:'client.exe',row,
    verified:true,country:'CN',revision:1}
  context.mock.method(Math,'random',() => 0)
  const first = await (await authority.issue({...input,proof:'first'})).json()
  assert.equal(first.node,'east')
  assert.equal(first.nodeName,'华东节点')
  Math.random.mock.mockImplementation(() => 0.999999)
  const second = await (await authority.issue({...input,proof:'second'})).json()
  assert.equal(second.node,'west')
  assert.equal(second.nodeName,'西部节点')
  assert.deepEqual(await (await authority.issue({...input,proof:'first'})).json(),first)
  assert.equal(sqlite.prepare('SELECT count(*) AS total FROM download_grants').get().total,2)
  await assert.rejects(authority.issue({...input,proof:'first',node:'west'}),{status:409})
  await assert.rejects(authority.issue({...input,proof:'first',candidates:['west']}),{status:409})
  await assert.rejects(authority.issue({...input,proof:'none',candidates:[]}),{status:403})
})

test('manual node selection and mandatory verification remain effective',async context => {
  const {sqlite,row,authority} = await setup(context)
  const input = {client:'test-client',node:'west',proof:'manual',filename:'client.exe',row,country:'CN',revision:1}
  assert.equal((await authority.issue({...input,verified:false})).status,204)
  assert.equal(sqlite.prepare('SELECT count(*) AS total FROM download_grants').get().total,0)
  assert.equal((await (await authority.issue({...input,verified:true})).json()).nodeName,'西部节点')
  for (const node of ['offline','unsynced','disabled','other']) {
    await assert.rejects(authority.issue({...input,node,proof:node,verified:true}),{status:409})
  }
  await assert.rejects(authority.issue({...input,node:'foreign',proof:'foreign',verified:true}),{status:409})
})
