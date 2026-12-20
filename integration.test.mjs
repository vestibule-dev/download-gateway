import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { simulate, until } from './simulation.mjs'
import { get } from 'node:http'
import { DatabaseSync } from 'node:sqlite'

test('same live grant denies foreign requests before metering and allows mainland ranges',async context => {
  const sim = await simulate({proxy:true,nodes:'east:18801'})
  context.after(sim.stop)
  const {url,cap} = await sim.issue(0)
  const denied = {'X-Real-IP':'198.51.100.1','CF-IPCountry':'CN','X-Forwarded-For':'192.0.2.1'}
  for (const init of [{},{headers:denied},{method:'HEAD',headers:denied},{headers:{...denied,Range:'bytes=0-511'}}]) {
    const response = await fetch(url,init)
    assert.equal(response.status,403)
    assert.equal((await response.arrayBuffer()).byteLength,0)
  }
  const approved = await fetch(url,{headers:{'X-Real-IP':'192.0.2.1',Range:'bytes=0-511'}})
  assert.equal(approved.status,206)
  assert.equal((await approved.arrayBuffer()).byteLength,512)
  assert.equal((await sim.issue(0)).remaining,cap-512)
})

test('local public picker does not expose simulated accounts or issue account links', async context => {
  const sim = await simulate()
  context.after(sim.stop)
  const origin = 'http://127.0.0.1:18800'
  sim.db.prepare('INSERT INTO releases VALUES(?,?,?,?,?,?,?)').run('client','windows','x64','1.0.0',
    'https://github.com/owner/client/releases/download/v1/app.exe',null,Date.now())
  for (const path of ['/download','/download.mjs','/platform.mjs']) {
    const response = await fetch(origin+path)
    assert.equal(response.status,200)
    assert.ok((await response.text()).length)
  }
  const info = await (await fetch(`${origin}/api/releases?os=windows&arch=x64`)).json()
  assert.equal(info.accounts,undefined)
  assert.equal(info.rows[0].latest,true)
  const link = await fetch(`${origin}/github?os=windows&arch=x64`,{redirect:'manual'})
  assert.equal(link.status,302)
  assert.equal(link.headers.get('location'),info.rows[0].url)
  const issue = await fetch(`${origin}/api/public/issue?os=windows&arch=x64&version=1.0.0`,
    {method:'POST',body:JSON.stringify({method:'account',account:'alice'})})
  assert.equal(issue.status,404)
  assert.equal(sim.db.prepare('SELECT count(*) AS num FROM grants').get().num,0)
})

test('HTTP concurrent last slot, HEAD, 304, Range, node binding, refund', async context => {
  const sim = await simulate({limited:true,idle:1800})
  context.after(sim.stop)
  const grants = await Promise.all([0,1,2,3].map(index => sim.issue(index)))
  assert.ok(grants.every(grant => grant.status===200),JSON.stringify(grants))
  const race = await Promise.all([sim.issue(4),sim.issue(5,'alice','west')])
  assert.deepEqual(race.map(row => row.status).sort(),[200,429])
  const {url} = grants[0]
  assert.equal((await sim.issue(0,'alice','west')).url,url)
  assert.equal((await fetch(url.replace('18801','18802'))).status,404)
  const head = await fetch(url,{method:'HEAD'})
  assert.equal((await fetch(url,{headers:{'If-None-Match':head.headers.get('etag')}})).status,304)
  assert.equal((await fetch(url,{headers:{Range:'bytes=9999999-'}})).status,416)
  for (const range of ['0-39999','20000-99999']) {
    const response = await fetch(url,{headers:{Range:`bytes=${range}`}})
    assert.equal(response.status,206)
    await response.arrayBuffer()
  }
  await until(() => sim.db.prepare(`SELECT count(*) AS num FROM grants WHERE state='closed'`).get().num===5)
  assert.equal(sim.db.prepare('SELECT sum(used) AS used FROM grants').get().used,120000)
  assert.equal(sim.db.prepare(`SELECT available FROM balances WHERE name='alice'`).get().available,524288000-120000)
  assert.ok([404,410].includes((await fetch(url)).status))
})

test('HTTP overdraft, recovery and shared cap', async context => {
  const sim = await simulate({idle:8000,size:2097152})
  context.after(sim.stop)
  const both = await Promise.all([sim.issue(0,'bob'),sim.issue(1,'bob','west')])
  assert.deepEqual(both.map(row => row.status).sort(),[200,402])
  const grant = both.find(row => row.url)
  await (await fetch(grant.url)).arrayBuffer()
  await delay(100)
  const node = grant.node==='east'?0:1
  const pid = (await sim.stats())[node].pid
  process.kill(pid)
  await until(async () => (await sim.stats())[node].pid!==pid && (await sim.catalog()).nodes.length===2)
  const rest = Number((await fetch(grant.url,{method:'HEAD'})).headers.get('x-remaining-bytes'))
  assert.equal(rest,4194304)
  await Promise.allSettled(Array.from({length:32},async () => (await fetch(grant.url)).arrayBuffer()))
  const row = await until(() => sim.db.prepare(`SELECT * FROM grants WHERE state='closed'`).get())
  assert.equal(row.used,6291456)
  assert.equal(row.lost,0)
})

test('kill during 100 MiB transfer, do not bill uncertain window or restore quota', async context => {
  const size = 100*1048576
  const sim = await simulate({idle:15000,interval:5000,size,count:1,nodes:'east:18801'})
  context.after(sim.stop)
  const grant = await sim.issue(0)
  const pid = (await sim.stats())[0].pid
  const incoming = await new Promise((resolve,reject) => get(grant.url,resolve).on('error',reject))
  incoming.pause()
  incoming.on('error',() => {})
  const db = new DatabaseSync(`${sim.dir}/east.sqlite`,{readOnly:true})
  context.after(() => db.close())
  await until(() => db.prepare('SELECT ceiling FROM links').get().ceiling>0)
  process.kill(pid)
  incoming.destroy()
  await until(async () => (await sim.stats())[0].pid!==pid && (await sim.catalog()).nodes.length===1)
  const row = db.prepare('SELECT * FROM links').get()
  assert.ok(row.lost>0 && row.lost<=4194304)
  assert.equal(row.ceiling,row.used+row.lost)
  const remaining = Number((await fetch(grant.url,{method:'HEAD'})).headers.get('x-remaining-bytes'))
  assert.equal(remaining,3*size-row.ceiling)
  await Promise.allSettled(Array.from({length:12},async () => {
    const response = await fetch(grant.url)
    for await (const buffer of response.body) assert.ok(buffer.length)
  }))
  const final = await until(() => sim.db.prepare(`SELECT * FROM grants WHERE state='closed'`).get(),30000)
  assert.equal(final.used,3*size-row.lost)
  assert.equal(final.lost,row.lost)
  assert.equal(sim.db.prepare(`SELECT available FROM balances WHERE name='alice'`).get().available,524288000-final.used)
  console.log({size,remaining,used:final.used,lost:final.lost})
})
