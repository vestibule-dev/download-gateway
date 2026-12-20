import { captcha } from './captcha.mjs'
import { check } from './check.mjs'

const digest = /^[a-f0-9]{64}$/
const nodeName = /^[a-z][a-z0-9_-]{0,63}$/
const idle = 900000
const maxSize = 2 ** 31
const fields = 'id,sha256,filename,size,deadline'
const inventory = `download_nodes AS nodes, json_each(nodes.inventory) AS asset`
const assetHash = `json_extract(asset.value,'$.sha256')`
const assetSize = `json_extract(asset.value,'$.size')`

export function reply(body,status=200,headers={}) {
  return Response.json(body,{status,headers:{'Cache-Control':'private, no-store',...headers}})
}

export function failure(error) {
  if (!error.status) {
    console.error('Gateway failure',error.name)
    return reply({error:'服务暂不可用'},503)
  }
  return reply({error:error.message},error.status,error.retry ? {'Retry-After':String(error.retry)} : {})
}

function config(env,node) {
  const origin = JSON.parse(env.NODE_ORIGINS || '{}')[node]
  const token = JSON.parse(env.NODE_TOKENS || '{}')[node]
  if (typeof node!=='string' || !nodeName.test(node) || typeof token!=='string' || token.length<32 ||
      !URL.canParse(origin) || new URL(origin).protocol!=='https:' || new URL(origin).origin!==origin) return null
  return {origin,token}
}

function threshold(env,now) {
  const seconds = Number(env.NODE_TIMEOUT_SECONDS ?? 90)
  check(Number.isInteger(seconds) && seconds>0,503,'心跳配置错误')
  return now-seconds*1000
}

async function hash(value) {
  const bytes = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))
  return Array.from(new Uint8Array(bytes),byte => byte.toString(16).padStart(2,'0')).join('')
}

export function gateway(env) {
  const service = captcha(env)
  return {
    async catalog(rows) {
      const keys = service.keys
      const available = Object.create(null)
      if (!Object.keys(keys).length || !rows.length) return {keys,available}
      const {results} = await env.DB.prepare(`SELECT nodes.node,${assetHash} AS sha256 FROM ${inventory}
        WHERE enabled=1 AND seen>? ORDER BY nodes.node`).bind(threshold(env,Date.now())).all()
      for (const {node,sha256} of results) {
        if (config(env,node)) (available[sha256] ??= []).push(node)
      }
      return {keys,available}
    },
    async issue(request,row,{node,method,token}) {
      const ip = request.headers.get('CF-Connecting-IP')
      check(ip && ip.length<=64,403,'缺少来源地址')
      const client = await hash(ip)
      const proof = await hash(`${method}:${token}`)
      const filename = decodeURIComponent(new URL(row.url).pathname.split('/').pop())
      check(!/[\x00-\x1f\x7f/\\]/.test(filename),400,'无效文件名')
      const stub = env.AUTHORITY.get(env.AUTHORITY.idFromName(client))
      const issue = verified => stub.fetch('https://authority.internal/issue',{
        method:'POST',body:JSON.stringify({client,proof,node,filename,sha256:row.sha256,verified})
      })
      const prior = await issue(false)
      if (prior.status!==204) return prior
      await service.verify(method,token,ip,proof)
      return issue(true)
    }
  }
}

export class Authority {
  constructor(state,env) {
    this.state = state
    this.env = env
  }

  async fetch(request) {
    try {
      const input = await request.json()
      return await this.state.blockConcurrencyWhile(async () => {
        try { return await this.issue(input) } catch (error) { return failure(error) }
      })
    } catch (error) { return failure(error) }
  }

  async issue({client,proof,node,filename,sha256,verified}) {
    const env = this.env
    const now = Date.now()
    const {origin} = config(env,node)
    const link = id => reply({url:`${origin}/d/${id}`,node})
    const prior = await env.DB.prepare(`SELECT * FROM download_grants WHERE proof=?`).bind(proof).first()
    if (prior) {
      check(prior.client===client && prior.node===node && prior.sha256===sha256 && prior.filename===filename &&
        prior.state!=='closed' && prior.deadline>now,409,'验证已使用')
      return link(prior.id)
    }
    if (env.IP_LIMIT!=='false') {
      const {results} = await env.DB.prepare(`SELECT issued FROM download_grants WHERE client=? AND issued>?
        ORDER BY issued DESC LIMIT 50`).bind(client,now-86400000).all()
      let retry = 0
      for (const [limit,window] of [[5,60000],[20,3600000],[50,86400000]]) {
        if (results.length>=limit) retry = Math.max(retry,results[limit-1].issued+window-now)
      }
      check(!retry,429,'签发次数已达上限',Math.ceil(retry/1000))
    }
    if (!verified) return new Response(null,{status:204})
    const id = await hash(crypto.randomUUID()+crypto.randomUUID())
    const inserted = await env.DB.prepare(`INSERT INTO download_grants
      (id,proof,client,node,instance,sha256,filename,size,issued,deadline)
      SELECT ?,?,?,nodes.node,nodes.instance,?,?,${assetSize},?,? FROM ${inventory}
      WHERE nodes.node=? AND enabled=1 AND seen>? AND ${assetHash}=?
      ON CONFLICT(proof) DO NOTHING RETURNING id`)
      .bind(id,proof,client,sha256,filename,now,now+idle,node,threshold(env,now),sha256).first()
    check(inserted,409,'节点库存已变化或验证已使用')
    return link(id)
  }
}

export async function expirePending(env) {
  const now = Date.now()
  return env.DB.prepare(`UPDATE download_grants SET state='closed',used=0,lost=0,
    ended=deadline,reason='unused',settled=? WHERE state='pending' AND deadline<=?`).bind(now,now).run()
}

export async function adminRoute(request,env,path) {
  check(env.RELEASE_ADMIN_TOKEN && request.headers.get('Authorization')===`Bearer ${env.RELEASE_ADMIN_TOKEN}`,403,'管理凭证无效')
  if (path==='/api/admin/nodes' && request.method==='POST') {
    const body = await request.json().catch(() => null)
    check(typeof body?.node==='string' && nodeName.test(body.node) && typeof body.enabled==='boolean',400,'无效节点设置')
    const changed = await env.DB.prepare(`UPDATE download_nodes SET enabled=? WHERE node=? RETURNING node`)
      .bind(Number(body.enabled),body.node).first()
    check(changed,404,'未知节点')
    return reply(changed)
  }
  check(path==='/api/admin/status' && request.method==='GET',405,'方法不允许')
  const {results:nodes} = await env.DB.prepare(`SELECT node,enabled,seen,json_array_length(inventory) AS files
    FROM download_nodes ORDER BY node`).bind().all()
  const {results:totals} = await env.DB.prepare(`SELECT node,state,count(*) AS grants,
    coalesce(sum(used),0) AS used,coalesce(sum(lost),0) AS lost FROM download_grants GROUP BY node,state`).bind().all()
  const {results:releases} = await env.DB.prepare(`SELECT * FROM releases ORDER BY created DESC LIMIT 100`).bind().all()
  const cutoff = threshold(env,Date.now())
  return reply({nodes:nodes.map(row => ({...row,online:row.seen>cutoff && Boolean(config(env,row.node))})),totals,releases})
}

async function settle(db,node,instance,record) {
  const {id,used,lost,ended,reason} = record
  check(typeof id==='string' && digest.test(id) && [used,lost,ended].every(value => Number.isSafeInteger(value) && value>=0)
    && ended>0 && ['idle','exhausted','unused','unavailable'].includes(reason),400,'无效结算')
  const grant = await db.prepare(`UPDATE download_grants SET state='closed',used=?,lost=?,ended=?,reason=?,settled=?
    WHERE id=? AND node=? AND instance=? AND state='active' AND ?<=3*size RETURNING id`)
    .bind(used,lost,ended,reason,Date.now(),id,node,instance,used+lost).first()
  if (!grant) {
    const prior = await db.prepare(`SELECT * FROM download_grants WHERE id=? AND node=? AND instance=?`)
      .bind(id,node,instance).first()
    check(prior && prior.state==='closed' && ['used','lost','ended','reason'].every(key => record[key]===prior[key]),409,'结算冲突')
  }
  return reply({id})
}

export async function nodeRoute(request,env,op) {
  check(request.method==='POST',405,'仅支持 POST')
  const node = request.headers.get('X-Node-ID')
  const instance = request.headers.get('X-Node-Instance')
  const settings = config(env,node)
  check(settings && request.headers.get('Authorization')===`Bearer ${settings.token}` &&
    instance && digest.test(instance),403,'节点认证失败')
  let body
  try { body = await request.json() } catch { throw Object.assign(Error('无效 JSON'),{status:400}) }
  check(body && typeof body==='object',400,'无效请求')
  const db = env.DB
  if (op==='register') {
    await db.prepare(`INSERT INTO download_nodes(node,instance) VALUES(?,?) ON CONFLICT DO NOTHING`)
      .bind(node,instance).run()
  }
  const registered = await db.prepare(`SELECT enabled FROM download_nodes WHERE node=? AND instance=?`)
    .bind(node,instance).first()
  check(registered,409,'节点未注册或实例不匹配')
  if (op==='settle') return settle(db,node,instance,body)
  if (op==='register') return reply({node})
  if (op==='manifest') {
    const {results} = await db.prepare(`SELECT sha256,url FROM releases WHERE sha256 IS NOT NULL
      GROUP BY sha256 ORDER BY max(created) DESC`).bind().all()
    return reply({files:results})
  }
  if (op==='heartbeat') {
    const {files,confirmed=[]} = body
    check(Array.isArray(files) && files.length<=10000 && files.every(file =>
      typeof file?.sha256==='string' && digest.test(file.sha256) && Number.isSafeInteger(file.size) &&
      file.size>0 && file.size<=maxSize) && new Set(files.map(file => file.sha256)).size===files.length,400,'无效库存')
    check(Array.isArray(confirmed) && confirmed.length<=100 && confirmed.every(id => typeof id==='string' && digest.test(id)),400,'无效确认')
    if (confirmed.length) {
      await db.prepare(`UPDATE download_grants SET confirmed=1 WHERE node=? AND instance=? AND state='active'
        AND id IN (SELECT value FROM json_each(?))`).bind(node,instance,JSON.stringify(confirmed)).run()
    }
    await db.prepare(`UPDATE download_nodes SET inventory=?,seen=? WHERE node=? AND instance=?`)
      .bind(JSON.stringify(files.map(({sha256,size}) => ({sha256,size}))),Date.now(),node,instance).run()
    const {results} = await db.prepare(`SELECT ${fields} FROM download_grants WHERE node=? AND instance=?
      AND state='active' AND confirmed=0 LIMIT 100`).bind(node,instance).all()
    return reply({grants:results})
  }
  if (op==='claim') {
    check(registered.enabled,403,'节点已停用')
    check(typeof body.id==='string' && digest.test(body.id),400,'无效授权')
    const grant = await db.prepare(`UPDATE download_grants SET state='active' WHERE id=? AND node=? AND instance=?
      AND state!='closed' AND deadline>? RETURNING ${fields}`).bind(body.id,node,instance,Date.now()).first()
    check(grant,404,'授权不存在或已失效')
    return reply(grant)
  }
  return reply({error:'未知操作'},404)
}
