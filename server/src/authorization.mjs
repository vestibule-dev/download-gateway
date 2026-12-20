import { captcha } from './captcha.mjs'
import { check } from './check.mjs'
import { allows, audit, effective, hash, matches, randomKey, readConfig, unseal } from './config.mjs'

const digest = /^[a-f0-9]{64}$/
const fields = 'id,sha256,filename,size,deadline,deadline-issued AS idle'
const inventory = `download_nodes AS nodes JOIN node_config AS cfg USING(node)
  JOIN node_products USING(node), json_each(nodes.inventory) AS asset`
const eligible = `nodes.enabled=1 AND nodes.seen>? AND cfg.deleted IS NULL AND
  (cfg.legacy=1 OR (cfg.applied=cfg.desired AND cfg.error IN ('','sync'))) AND node_products.product=?`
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

export function gateway(env,config,country) {
  const {settings,revision} = config
  let service, available
  return {
    async catalog(rows) {
      service = captcha(settings,await unseal(env.RELEASE_ADMIN_TOKEN,config.secrets))
      const keys = service.keys
      available = Object.create(null)
      const nodeNames = Object.create(null)
      if (!Object.keys(keys).length || !rows.length) return {keys,available,nodeNames}
      const wanted = new Set(rows.map(row => row.sha256))
      const {results} = await env.DB.prepare(`SELECT DISTINCT nodes.node,cfg.name,cfg.overrides,${assetHash} AS sha256 FROM ${inventory}
        WHERE ${eligible} ORDER BY nodes.node`).bind(Date.now()-settings.timeout*1000,rows[0].product).all()
      for (const {node,name,sha256,overrides} of results) {
        if (wanted.has(sha256) && allows(effective(settings,JSON.parse(overrides)).regions,country)) {
          (available[sha256] ??= []).push(node)
          nodeNames[node] = name
        }
      }
      return {keys,available,nodeNames}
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
        method:'POST',body:JSON.stringify({client,proof,node,candidates:available[row.sha256],filename,row,verified,country,revision})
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

  async issue({client,proof,node,candidates,filename,row,verified,country,revision}) {
    const db = this.env.DB
    const now = Date.now()
    const {product,os,arch,version,sha256} = row
    const config = await readConfig(db)
    const settings = config.settings
    const prior = await db.prepare('SELECT * FROM download_grants WHERE proof=?').bind(proof).first()
    if (node==='') {
      check(Array.isArray(candidates) && candidates.length>0,403,'暂无可用节点')
      node = prior?.node ?? candidates[Math.floor(Math.random()*candidates.length)]
      check(candidates.includes(node),409,'节点库存已变化，请重新验证')
    }
    const entry = await db.prepare('SELECT origin,name,overrides FROM node_config WHERE node=? AND deleted IS NULL').bind(node).first()
    check(config.revision===revision && entry && allows(effective(settings,JSON.parse(entry.overrides)).regions,country),
      409,'配置已变化，请刷新')
    const link = id => reply({url:`${entry.origin}/d/${id}`,node,nodeName:entry.name})
    if (prior) {
      check(prior.client===client && prior.node===node && prior.sha256===sha256 && prior.filename===filename &&
        prior.state!=='closed' && prior.deadline>now,409,'验证已使用')
      return link(prior.id)
    }
    if (settings.ipLimit) {
      const {minute,hour,day} = settings
      const {results} = await db.prepare(`SELECT issued FROM download_grants WHERE client=? AND issued>?
        ORDER BY issued DESC LIMIT ?`).bind(client,now-86400000,Math.max(minute,hour,day)).all()
      let retry = 0
      for (const [limit,window] of [[minute,60000],[hour,3600000],[day,86400000]]) {
        if (results.length>=limit) retry = Math.max(retry,results[limit-1].issued+window-now)
      }
      check(!retry,429,'签发次数已达上限',Math.ceil(retry/1000))
    }
    if (!verified) return new Response(null,{status:204})
    const id = randomKey()
    const inserted = await db.prepare(`INSERT INTO download_grants
      (id,proof,client,node,instance,sha256,filename,size,issued,deadline)
      SELECT ?,?,?,nodes.node,nodes.instance,?,?,${assetSize},?,? FROM ${inventory}
      WHERE nodes.node=? AND ${eligible} AND ${assetHash}=? AND (SELECT revision FROM gateway_config)=?
      AND EXISTS(SELECT 1 FROM published WHERE product=? AND os=? AND arch=? AND version=? AND sha256=?)
      ON CONFLICT(proof) DO NOTHING RETURNING id`)
      .bind(id,proof,client,sha256,filename,now,now+settings.ttl*1000,node,now-settings.timeout*1000,
        product,sha256,revision,product,os,arch,version,sha256).first()
    check(inserted,409,'节点库存已变化或验证已使用')
    return link(id)
  }
}

export async function expirePending(env) {
  const now = Date.now()
  return env.DB.prepare(`UPDATE download_grants SET state='closed',used=0,lost=0,
    ended=deadline,reason='unused',settled=? WHERE state='pending' AND deadline<=?`).bind(now,now).run()
}

async function settle(db,node,instance,record) {
  const {id,used,lost,ended,reason} = record
  check(matches(id,digest) && [used,lost,ended].every(value => Number.isSafeInteger(value) && value>=0)
    && ended>0 && ['idle','exhausted','unused','unavailable'].includes(reason),400,'无效结算')
  const grant = await db.prepare(`UPDATE download_grants SET state='closed',used=?,lost=?,ended=?,reason=?,settled=?
    WHERE id=? AND node=? AND instance=? AND state='active' AND ?<=3*size RETURNING id`)
    .bind(used,lost,ended,reason,Date.now(),id,node,instance,used+lost).first()
  if (!grant) {
    const prior = await db.prepare('SELECT * FROM download_grants WHERE id=? AND node=? AND instance=?')
      .bind(id,node,instance).first()
    check(prior && prior.state==='closed' && ['used','lost','ended','reason'].every(key => record[key]===prior[key]),409,'结算冲突')
  }
  return reply({id})
}

const manifest = `SELECT sha256,url FROM published JOIN node_products USING(product)
  WHERE node=? AND sha256 IS NOT NULL GROUP BY sha256 ORDER BY max(created) DESC`

async function configuration(db,node) {
  const {settings,revision} = await readConfig(db)
  const row = await db.prepare(`SELECT overrides,desired,enabled FROM node_config JOIN download_nodes USING(node)
    WHERE node=? AND deleted IS NULL AND (SELECT revision FROM gateway_config)=?`).bind(node,revision).first()
  check(row,409,'配置已变更，请重试')
  const {results} = await db.prepare('SELECT product FROM node_products JOIN products USING(product) WHERE node=? AND enabled=1').bind(node).all()
  return {version:row.desired,enabled:!!row.enabled,products:results.map(item => item.product),
    ...effective(settings,JSON.parse(row.overrides))}
}

export async function nodeRoute(request,env,op) {
  check(request.method==='POST',405,'仅支持 POST')
  const db = env.DB
  const claimed = request.headers.get('X-Node-ID')
  const instance = request.headers.get('X-Node-Instance')
  const bearer = request.headers.get('Authorization')
  check(bearer?.startsWith('Bearer ') && matches(instance,digest),403,'节点认证失败')
  const key = await hash(bearer.slice(7))
  const entry = await db.prepare(`SELECT node,instance,enabled,legacy,desired,error FROM node_config
    JOIN download_nodes USING(node) WHERE digest=? AND deleted IS NULL`).bind(key).first()
  check(entry && (!claimed || claimed===entry.node),403,'节点认证失败')
  const {node,legacy} = entry
  const body = await request.json().catch(() => null)
  check(body && typeof body==='object' && !Array.isArray(body),400,'无效请求')
  if (op==='bootstrap' || (legacy && op==='register' && claimed===node)) {
    const bound = await db.prepare(`UPDATE download_nodes SET instance=? WHERE node=? AND instance IN ('',?)
      AND EXISTS(SELECT 1 FROM node_config WHERE node=? AND digest=?) RETURNING node`).bind(instance,node,instance,node,key).first()
    check(bound,409,'节点已绑定其他实例')
    if (op==='register') return reply({node})
    if (legacy) await db.prepare('UPDATE node_config SET legacy=0,applied=0 WHERE node=? AND digest=?').bind(node,key).run()
    return reply({node,config:await configuration(db,node),files:(await db.prepare(manifest).bind(node).all()).results})
  }
  check(entry.instance===instance,409,'节点未注册或实例不匹配')
  check(!legacy || claimed===node,403,'节点认证失败')
  if (op==='settle') return settle(db,node,instance,body)
  if (op==='manifest') return reply({files:(await db.prepare(manifest).bind(node).all()).results})
  if (op==='heartbeat') {
    const {files,confirmed=[],applied=0,restart=false,error=''} = body
    check(Array.isArray(files) && files.length<=10000 && files.every(file =>
      matches(file?.sha256,digest) && Number.isSafeInteger(file.size) && file.size>0 && file.size<=2**31)
      && new Set(files.map(file => file.sha256)).size===files.length,400,'无效库存')
    check(Array.isArray(confirmed) && confirmed.length<=100 && confirmed.every(id => matches(id,digest)),400,'无效确认')
    check(Number.isSafeInteger(applied) && applied>=0 && applied<=entry.desired && typeof restart==='boolean' &&
      ['','invalid-config','country-db','listen','sync'].includes(error),400,'无效应用状态')
    const actions = [
      db.prepare('UPDATE download_nodes SET inventory=?,seen=? WHERE node=? AND instance=?')
        .bind(JSON.stringify(files.map(({sha256,size}) => ({sha256,size}))),Date.now(),node,instance),
      db.prepare('UPDATE node_config SET applied=?,restart=?,error=? WHERE node=? AND digest=?')
        .bind(applied,+restart,error,node,key)
    ]
    if (error && error!==entry.error) actions.push(audit(db,'节点异常：'+error,node,entry.desired))
    if (confirmed.length) actions.push(db.prepare(`UPDATE download_grants SET confirmed=1 WHERE node=? AND instance=? AND state='active'
      AND id IN (SELECT value FROM json_each(?))`).bind(node,instance,JSON.stringify(confirmed)))
    await db.batch(actions)
    const {results} = await db.prepare(`SELECT ${fields} FROM download_grants WHERE node=? AND instance=?
      AND state='active' AND confirmed=0 LIMIT 100`).bind(node,instance).all()
    return reply({grants:results,config:!legacy && applied!==entry.desired ? await configuration(db,node) : undefined})
  }
  if (op==='claim') {
    check(entry.enabled,403,'节点已停用')
    check(matches(body.id,digest),400,'无效授权')
    const grant = await db.prepare(`UPDATE download_grants SET state='active' WHERE id=? AND node=? AND instance=?
      AND state!='closed' AND deadline>? AND EXISTS(SELECT 1 FROM download_nodes JOIN node_config USING(node)
        WHERE node=? AND digest=? AND enabled=1 AND (legacy=1 OR (applied=desired AND error IN ('','sync'))))
      RETURNING ${fields}`).bind(body.id,node,instance,Date.now(),node,key).first()
    check(grant,404,'授权不存在或已失效')
    return reply(grant)
  }
  return reply({error:'未知操作'},404)
}
