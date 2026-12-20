import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from './ledger.mjs'
import { localDatabase } from './local-releases.mjs'
import { detect, selectRelease } from './public/platform.mjs'
import { syncAsset } from './sync.mjs'
import edge from './edge.mjs'
import { releaseRoute } from './releases.mjs'

const base = 'https://example.org'
const repo = 'owner/client'
const asset = {product:'client',os:'windows',arch:'x64',version:'1.10.0',
  url:`https://github.com/${repo}/releases/download/v1.10.0/client.exe`}
const digest = createHash('sha256').update('ok').digest('hex')
function setup(context) {
  const db = openStore(':memory:')
  context.after(() => db.close())
  const env = {DB:localDatabase(db),GITHUB_REPOSITORY:repo,RELEASE_ADMIN_TOKEN:'test-only',
    ASSETS:{fetch:async () => new Response('picker')}}
  const publish = (body,token='test-only') => edge.fetch(new Request(`${base}/api/admin/releases`,{
    method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify(body)
  }),env)
  const get = (path,country) => {
    const request = new Request(base+path,{headers:{'user-agent':'Windows NT 10.0; Win64; x64'}})
    request.cf = {country}
    return edge.fetch(request,env)
  }
  return {db,publish,get,env}
}

test('publish requires admin and immutable allowlisted release assets',async context => {
  const {publish} = setup(context)
  assert.equal((await publish(asset,'wrong')).status,403)
  for (const url of ['https://example.org/app.exe',asset.url.replace('owner/','other/'),
    asset.url+'?evil',asset.url.replace('client.exe','%2e%2e'),asset.url.replace('github.com','github.com@host')]) {
    assert.equal((await publish({...asset,url})).status,400)
  }
  assert.equal((await publish(asset)).status,200)
  assert.equal((await publish({...asset,sha256:digest})).status,200)
  assert.equal((await publish({...asset,url:asset.url+'2'})).status,409)
})

test('mainland picker, overseas redirect and explicit version selection',async context => {
  const {publish,get} = setup(context)
  const earlier = {...asset,version:'1.9.0',url:asset.url.replace('1.10','1.9')}
  const arm = {...earlier,arch:'arm64',url:earlier.url.replace('client.exe','arm.exe')}
  for (const row of [asset,earlier,arm]) assert.equal((await publish(row)).status,200)
  for (const country of ['CN','US','JP','HK','MO','TW','XX',undefined]) {
    const response = await get('/download',country)
    if (country==='CN') {
      assert.equal(response.status,200)
      assert.equal(await response.text(),'picker')
    } else {
      assert.equal(response.status,302)
      assert.equal(response.headers.get('location'),asset.url)
      assert.equal((await get('/download?os=macos',country)).headers.get('location'),`https://github.com/${repo}/releases`)
    }
    const data = await (await get('/api/releases',country)).json()
    assert.equal(data.mainland,country==='CN')
    assert.equal(selectRelease(data.rows,data).version,'1.10.0')
    assert.equal(data.rows.filter(row => row.latest).length,2)
    assert.equal((await get('/github',country)).headers.get('location'),asset.url)
    assert.equal((await get('/github?version=1.9.0',country)).headers.get('location'),earlier.url)
    assert.equal((await get('/github?os=windows&arch=arm64',country)).headers.get('location'),arm.url)
    assert.equal((await get('/github?version=3.0.0',country)).status,country==='CN'?404:302)
  }
})

test('redirect and mirror access flags operate independently',async context => {
  const {publish,env,get} = setup(context)
  await publish({...asset,sha256:digest})
  const mirror = {catalog:() => ({keys:{turnstile:'site'},available:{[digest]:['east']}}),issue:() => Response.json({ok:true})}
  for (const redirect of ['true','false']) {
    for (const restricted of ['true','false']) {
      env.OVERSEAS_REDIRECT = redirect
      env.NODE_CN_ONLY = restricted
      const page = await get('/download?manual=1','US')
      assert.equal(page.status,redirect==='true'?302:200)
      const headers = {'CF-IPCountry':'CN','User-Agent':'Windows NT 10.0; Win64; x64'}
      const request = new Request(`${base}/api/releases`,{headers})
      request.cf = {country:'US'}
      const data = await (await releaseRoute(request,env,null,mirror)).json()
      assert.equal(Boolean(data.mirror.available[digest]),restricted==='false')
      const issue = new Request(`${base}/api/public/issue?version=1.10.0`,{method:'POST',headers,
        body:JSON.stringify({node:'east',method:'turnstile',token:'mock'})})
      issue.cf = {country:'US'}
      const domestic = issue.clone()
      domestic.cf = {country:'CN'}
      assert.equal((await releaseRoute(issue,env,null,mirror)).status,restricted==='true'?403:200)
      assert.equal((await releaseRoute(domestic,env,null,mirror)).status,200)
    }
  }
})

test('binding returns only eligible mirrors and rechecks online inventory before issuing',async context => {
  const {publish,env,get} = setup(context)
  await publish({...asset,sha256:digest})
  env.NODE_REGIONS = JSON.stringify({east:['CN'],west:['JP']})
  let online = true
  let issued = 0
  env.MIRROR_SERVICE = {async fetch(request) {
    if (new URL(request.url).pathname==='/catalog') {
      return Response.json({keys:{turnstile:'site'},available:{[digest]:online?['east','west','unknown']:[],other:['east']}})
    }
    issued++
    const body = await request.json()
    assert.equal(body.country,'CN')
    assert.equal(body.sha256,digest)
    return Response.json({url:'https://example.org/d/test',node:body.node})
  }}
  const submit = node => {
    const request = new Request(`${base}/api/public/issue?os=windows&arch=x64&version=1.10.0`,{
      method:'POST',body:JSON.stringify({node,method:'turnstile',token:'mock',country:'JP'})
    })
    request.cf = {country:'CN'}
    return edge.fetch(request,env)
  }
  const catalog = async country => (await (await get('/api/releases',country)).json()).mirror.available
  assert.deepEqual(await catalog('US'),{})
  assert.deepEqual(await catalog('CN'),{[digest]:['east']})
  assert.equal((await submit('west')).status,403)
  assert.equal((await submit('east')).status,200)
  online = false
  assert.equal((await submit('east')).status,403)
  assert.equal(issued,1)
  env.MIRROR_SERVICE.fetch = async () => {throw Error('offline')}
  assert.deepEqual(await catalog('CN'),{})
  assert.equal((await submit('east')).status,503)
  assert.equal((await get('/github','CN')).headers.get('location'),asset.url)
})

test('device hints take priority over UA; ambiguous Macs stay undecided',() => {
  assert.deepEqual(detect({ua:'Macintosh; Intel Mac OS X 10_15_7'}),{os:'macos',arch:null})
  assert.deepEqual(detect({platform:'macOS',architecture:'arm',bitness:'64'}),{os:'macos',arch:'arm64'})
  assert.deepEqual(detect({platform:'Windows',architecture:'arm',bitness:'64',ua:'Win64; x64'}),{os:'windows',arch:'arm64'})
  assert.deepEqual(detect({ua:'Linux; Android 14; aarch64'}),{os:'android',arch:'arm64'})
  assert.deepEqual(detect({ua:'Linux x86_64'}),{os:'linux',arch:'x64'})
})

test('mirror only registers a complete, verified asset',async context => {
  const {db} = setup(context)
  const dir = mkdtempSync(join(tmpdir(),'gateway-sync-'))
  context.after(() => rmSync(dir,{recursive:true,force:true}))
  const row = {...asset,sha256:digest}
  await assert.rejects(syncAsset(row,repo,dir,db,async () => new Response('bad')),/校验失败/)
  assert.deepEqual(readdirSync(dir),[])
  await syncAsset(row,repo,dir,db,async () => new Response('ok'))
  assert.equal(db.prepare('SELECT size FROM mirrors').get().size,2)
})
