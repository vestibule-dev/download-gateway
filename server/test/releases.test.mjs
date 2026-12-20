import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { importSQL,rotateSQL } from '../scripts/maintenance.mjs'
import { defaults,effective,hash,unseal,validate } from '../src/config.mjs'
import { validRelease } from '../src/releases.mjs'
import { detect,selectRelease } from '../public/platform.mjs'

test('device detection respects platform hints and ambiguous Macs',() => {
  assert.deepEqual(detect({ua:'Macintosh; Intel Mac OS X 10_15_7'}),{os:'macos',arch:null})
  assert.deepEqual(detect({platform:'macOS',architecture:'arm',bitness:'64'}),{os:'macos',arch:'arm64'})
  assert.deepEqual(detect({platform:'Windows',architecture:'arm',bitness:'64',ua:'Win64; x64'}),{os:'windows',arch:'arm64'})
  assert.deepEqual(detect({ua:'Linux; Android 14; aarch64'}),{os:'android',arch:'arm64'})
  assert.deepEqual(detect({ua:'Linux x86_64'}),{os:'linux',arch:'x64'})
})

test('release selection and repository validation',() => {
  const row = {product:'client',os:'windows',arch:'x64',version:'1.0.0',url:'https://github.com/owner/client/releases/download/v1/app.exe'}
  assert.ok(validRelease(row,'owner/client'))
  for (const url of [row.url+'?query',row.url.replace('app.exe','%2e%2e'),row.url.replace('app.exe','%FF'),
    row.url.replace('owner','other'),row.url.replace('github.com','github.com@host')]) {
    assert.equal(validRelease({...row,url},'owner/client'),false)
  }
  assert.equal(selectRelease([row],row),row)
  assert.equal(selectRelease([row],{...row,version:'1.0.1'}),undefined)
})

test('node restrictions can only narrow global settings, including empty intersection',() => {
  assert.deepEqual(effective(defaults,{regions:null}).regions,['CN'])
  assert.deepEqual(effective(defaults,{regions:['JP']}).regions,[])
  assert.deepEqual(effective({...defaults,regions:null},{regions:['JP']}).regions,['JP'])
  for (const values of [{proxy:'::/0'},{listen:':80'},{concurrency:0},{heartbeat:0},{regions:'CN'},{ttl:100}]) {
    assert.throws(() => validate(values,true))
  }
})

test('non-destructive migration, legacy binding and administrator key rotation',async context => {
  const db = new DatabaseSync(':memory:')
  context.after(() => db.close())
  const read = file => readFileSync(new URL('../sql/'+file,import.meta.url),'utf8')
  const nodeKey = 'old-node-token-'.repeat(3)
  const adminKey = 'old-admin-token-'.repeat(3)
  const nextKey = 'new-admin-token-'.repeat(3)
  db.exec(read('releases.sql'))
  db.exec(`INSERT INTO releases VALUES('client','windows','x64','1.0.0','historical-url','digest',1);
    INSERT INTO download_nodes VALUES('east','saved-instance',0,123,'[{"sha256":"digest","size":20}]');
    INSERT INTO download_grants(id,proof,client,node,instance,sha256,filename,size,issued,deadline,state,used,lost)
      VALUES('grant','p','ip','east','saved-instance','digest','app.exe',20,1,2,'closed',40,3);`)
  const snapshot = () => ['download_nodes','download_grants','releases'].map(table => db.prepare(`SELECT * FROM ${table}`).all())
  const before = snapshot()
  db.exec(read('management.sql'))
  db.exec(read('management.sql'))
  const sql = await importSQL({GITHUB_REPOSITORY:'owner/client',RELEASE_ADMIN_TOKEN:adminKey,
    TURNSTILE_SITEKEY:'public',TURNSTILE_SECRET:'secret-site-key',NODE_ORIGINS:{east:'https://east.example.org'},
    NODE_TOKENS:{east:nodeKey},NODE_REGIONS:{east:['CN']}})
  for (const secret of [adminKey,nodeKey,'secret-site-key']) assert.ok(!sql.includes(secret))
  db.exec(sql)
  db.exec(read('verify.sql'))
  assert.throws(() => db.exec(sql))
  const row = db.prepare('SELECT * FROM node_config').get()
  assert.equal(row.legacy,1)
  assert.equal(row.digest,await hash(nodeKey))
  const config = () => db.prepare('SELECT * FROM gateway_config').get()
  assert.equal((await unseal(adminKey,config().secrets)).turnstile,'secret-site-key')
  await assert.rejects(rotateSQL(config(),'incorrect',nextKey))
  const rotate = await rotateSQL(config(),adminKey,nextKey)
  assert.ok(!rotate.includes(nextKey))
  db.exec(rotate)
  assert.throws(() => db.exec(rotate))
  await assert.rejects(unseal(adminKey,config().secrets))
  assert.equal((await unseal(nextKey,config().secrets)).turnstile,'secret-site-key')
  assert.deepEqual(snapshot(),before)
})
