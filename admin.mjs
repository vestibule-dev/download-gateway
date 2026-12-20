import { check } from './check.mjs'
import { reply } from './authorization.mjs'
import { validRelease } from './releases.mjs'
import { audit, effective, hash, isObject, matches, nodeName, productName, randomKey,
  readConfig, repositoryName, seal, unseal, validate, validOrigin } from './config.mjs'

const cookieName = '__Host-gateway'
const duration = 8*3600
const cookie = value => ({'Set-Cookie':`${cookieName}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${value?duration:0}`})
const same = async (left,right) => await hash(left)===await hash(right)
const nameOK = value => matches(value,/^[^\x00-\x1f]{1,80}$/) && value.trim()===value

async function bodyOf(request) {
  check(request.headers.get('Content-Type')?.split(';')[0]==='application/json',415,'需要 JSON')
  const body = await request.json().catch(() => null)
  check(isObject(body),400,'无效 JSON')
  return body
}

async function authenticate(request,env,session) {
  const {DB:db,RELEASE_ADMIN_TOKEN:token} = env
  check(token,503,'未配置管理员密钥')
  const authorization = request.headers.get('Authorization')
  if (!session && authorization) {
    check(await same(authorization,`Bearer ${token}`),403,'管理凭证无效')
    return true
  }
  const method = request.method
  if (method!=='GET') check(request.headers.get('Origin')===new URL(request.url).origin,403,'请通过同源后台操作')
  const now = Date.now()
  const sessionHash = value => hash(`${token}:session:${value}`)
  if (session && method==='POST') {
    const client = await hash(request.headers.get('CF-Connecting-IP') || 'unknown')
    const {attempts,expires} = await db.prepare(`INSERT INTO login_limits VALUES(?,1,?)
      ON CONFLICT(client) DO UPDATE SET attempts=CASE WHEN expires<=? THEN 1 ELSE attempts+1 END,
      expires=CASE WHEN expires<=? THEN excluded.expires ELSE expires END RETURNING attempts,expires`)
      .bind(client,now+600000,now,now).first()
    check(attempts<=8,429,'尝试过多，请稍后登录',Math.ceil((expires-now)/1000))
    const input = await bodyOf(request)
    if (typeof input.token!=='string' || !await same(input.token,token)) {
      await audit(db,'登录失败','管理员').run()
      check(false,403,'管理员密钥无效')
    }
    const id = randomKey()
    await db.batch([
      db.prepare('DELETE FROM login_limits WHERE client=?').bind(client),
      db.prepare('INSERT INTO admin_sessions VALUES(?,?)').bind(await sessionHash(id),now+duration*1000),
      audit(db,'登录','管理员')
    ])
    return reply({authenticated:true},200,cookie(id))
  }
  const value = request.headers.get('Cookie')?.split(/;\s*/).find(entry => entry.startsWith(cookieName+'='))?.split('=')[1]
  const digest = await sessionHash(value || '')
  if (session && method==='DELETE') {
    await db.prepare('DELETE FROM admin_sessions WHERE digest=?').bind(digest).run()
    return reply({authenticated:false},200,cookie(''))
  }
  const active = value && await db.prepare('SELECT expires FROM admin_sessions WHERE digest=? AND expires>?').bind(digest,now).first()
  check(active,403,'请重新登录')
  if (!session) return false
  check(method==='GET',405,'方法不允许')
  return reply({authenticated:true,expires:active.expires})
}

async function snapshot(db,config) {
  const now = Date.now()
  const [{results:nodes},{results:products},{results:relations},{results:releases},{results:totals},stats,version] = await db.batch([
    db.prepare(`SELECT node,name,enabled,seen,instance!='' AS bound,origin,overrides,desired,applied,error,restart,legacy,
      inventory,(SELECT count(*) FROM download_grants g WHERE g.node=n.node AND state!='closed') AS pending
      FROM download_nodes n JOIN node_config USING(node) WHERE deleted IS NULL ORDER BY node`),
    db.prepare('SELECT * FROM products ORDER BY is_default DESC,product'),
    db.prepare('SELECT * FROM node_products'),
    db.prepare(`SELECT releases.*,withdrawn.product IS NULL AS enabled FROM releases
      LEFT JOIN withdrawn USING(product,os,arch,version) ORDER BY created DESC`),
    db.prepare(`SELECT node,state,count(*) AS grants,coalesce(sum(used),0) AS used,
      coalesce(sum(lost),0) AS lost FROM download_grants GROUP BY node,state`),
    db.prepare("SELECT count(*) AS today FROM download_grants WHERE issued>=? AND state!='pending' AND reason IS NOT 'unused'")
      .bind(Math.floor(now/86400000)*86400000),
    db.prepare('SELECT revision FROM gateway_config')
  ])
  check(version.results[0].revision===config.revision,409,'配置已更新，请刷新')
  for (const row of nodes) {
    row.overrides = JSON.parse(row.overrides)
    row.runtime = effective(config.settings,row.overrides)
    row.online = row.seen>now-config.settings.timeout*1000
    row.products = relations.filter(link => link.node===row.node).map(link => link.product)
    row.assets = JSON.parse(row.inventory).map(file => file.sha256)
    row.files = row.assets.length
    delete row.inventory
  }
  for (const product of products) {
    product.nodes = nodes.filter(row => row.products.includes(product.product)).map(row => row.node)
  }
  return {nodes,products,releases,totals,today:stats.results[0].today,revision:config.revision}
}

async function github(db,product) {
  const row = await db.prepare('SELECT repository FROM products WHERE product=?').bind(product).first()
  check(row,404,'产品不存在')
  const response = await fetch(`https://api.github.com/repos/${row.repository}/releases?per_page=30`,{
    headers:{Accept:'application/vnd.github+json','User-Agent':'Installer-Gateway'},redirect:'manual',signal:AbortSignal.timeout(10000)
  })
  check(response.ok,502,'GitHub 读取失败，请检查公开仓库与 API 限额')
  const releases = (await response.json()).filter(item => !item.draft).map(item => ({
    tag:item.tag_name,assets:item.assets.map(asset => ({name:asset.name,url:asset.browser_download_url,
      sha256:asset.digest?.startsWith('sha256:') ? asset.digest.slice(7) : ''}))
  }))
  return reply({releases})
}

async function updateSettings(ctx) {
  const {db,config,body,commit,token,next} = ctx
  const stored = {...config.stored,...validate(body.settings)}
  const settings = {...config.settings,...stored}
  effective(settings,{})
  const {results} = await db.prepare('SELECT overrides FROM node_config WHERE deleted IS NULL').all()
  for (const row of results) effective(settings,JSON.parse(row.overrides))
  const secrets = await unseal(token,config.secrets)
  for (const method of ['turnstile','hcaptcha']) {
    const value = body[method+'Secret']
    if (value!==undefined && value!=='') {
      check(matches(value,/^[!-~]{1,2048}$/),400,'无效验证码私钥')
      secrets[method] = value
    }
    check(!settings[method] || secrets[method],400,'请填写对应的验证码私钥')
  }
  return commit('更新配置',Object.keys(body.settings).join('、') || '验证码',[
    db.prepare('UPDATE gateway_config SET settings=?,secrets=?').bind(JSON.stringify(stored),await seal(token,secrets)),
    db.prepare("UPDATE node_config SET desired=?,error='' WHERE deleted IS NULL").bind(next)
  ])
}

async function editProduct({db,body,commit,next},id) {
  const {product=id,name,repository,enabled=true,is_default=false} = body
  check(matches(product,productName) && (!id || id===product) && nameOK(name) && matches(repository,repositoryName)
    && typeof enabled==='boolean' && typeof is_default==='boolean' && (!is_default || enabled),400,'请检查产品、仓库与默认状态')
  const existing = await db.prepare('SELECT * FROM products WHERE product=?').bind(product).first()
  if (id) check(existing,404,'产品不存在')
  else check(!existing,409,'产品标识已使用，请编辑现有产品')
  const first = !await db.prepare('SELECT product FROM products WHERE is_default=1').first()
  const primary = is_default || (first && enabled)
  check(!existing?.is_default || primary,409,'请先指定其他默认产品')
  const actions = []
  if (primary) actions.push(db.prepare('UPDATE products SET is_default=0 WHERE is_default=1'))
  actions.push(db.prepare(`INSERT INTO products VALUES(?,?,?,?,?) ON CONFLICT(product) DO UPDATE SET
    name=excluded.name,repository=excluded.repository,enabled=excluded.enabled,is_default=excluded.is_default`)
    .bind(product,name,repository,+enabled,+primary))
  if (body.nodes!==undefined) {
    check(Array.isArray(body.nodes) && body.nodes.every(node => matches(node,nodeName)),400,'无效节点列表')
    const ids = JSON.stringify(body.nodes)
    const count = await db.prepare(`SELECT count(*) AS total FROM node_config WHERE deleted IS NULL
      AND node IN (SELECT value FROM json_each(?))`).bind(ids).first()
    check(count.total===body.nodes.length,400,'节点不存在或重复')
    actions.push(db.prepare('DELETE FROM node_products WHERE product=?').bind(product),
      db.prepare('INSERT INTO node_products SELECT value,? FROM json_each(?)').bind(product,ids))
  }
  actions.push(db.prepare("UPDATE node_config SET desired=?,error='' WHERE deleted IS NULL").bind(next))
  return commit(existing?'修改产品':'创建产品',product,actions)
}

async function editNode(ctx,id,operation) {
  const {db,body,method,next,commit,config} = ctx
  const node = id || body.node || `node-${randomKey().slice(0,10)}`
  check(matches(node,nodeName) && (!id || !body.node || id===body.node),400,'无效节点编号')
  const prior = await db.prepare(`SELECT * FROM node_config JOIN download_nodes USING(node)
    WHERE node=? AND deleted IS NULL`).bind(node).first()
  if (id || !body.origin) check(prior,404,'节点不存在')
  if (!id && body.origin) check(!prior,409,'节点编号已使用')
  if (!id && !body.origin) check(typeof body.enabled==='boolean' && Object.keys(body).every(key =>
    ['node','enabled','revision'].includes(key)),400,'请指定节点启停状态')
  const actions = []
  if (method==='DELETE' || operation==='rebind') {
    check(!prior.enabled,409,'请先停用节点')
    check(!await db.prepare("SELECT id FROM download_grants WHERE node=? AND state!='closed' LIMIT 1").bind(node).first(),
      409,'请等待所有授权结算后重试')
    if (method==='DELETE') return commit('删除节点',node,[
      db.prepare('DELETE FROM node_products WHERE node=?').bind(node),
      db.prepare('UPDATE node_config SET deleted=?,digest=NULL WHERE node=?').bind(Date.now(),node)
    ])
    actions.push(db.prepare("UPDATE download_nodes SET instance='',inventory='[]',seen=0 WHERE node=?").bind(node),
      db.prepare("UPDATE node_config SET applied=0,restart=0,error='',legacy=0 WHERE node=?").bind(node))
  }
  if (operation) {
    const secret = randomKey()
    actions.push(db.prepare('UPDATE node_config SET digest=?,desired=?,applied=0 WHERE node=?').bind(await hash(secret),next,node),
      db.prepare('UPDATE download_nodes SET seen=0 WHERE node=?').bind(node))
    return commit(operation==='rebind'?'解除绑定并重置密钥':'重置密钥',node,actions,{node,secret})
  }
  const {name=prior?.name,origin=prior?.origin,enabled=prior?Boolean(prior.enabled):true,
    overrides=JSON.parse(prior?.overrides || '{}'),products} = body
  check(nameOK(name) && validOrigin(origin) && typeof enabled==='boolean',400,'请检查名称、HTTPS 域名和启用状态')
  effective(config.settings,validate(overrides,true))
  const secret = prior ? undefined : randomKey()
  if (prior) {
    actions.push(db.prepare('UPDATE download_nodes SET enabled=? WHERE node=?').bind(+enabled,node),
      db.prepare("UPDATE node_config SET name=?,origin=?,overrides=?,desired=?,error='' WHERE node=?")
        .bind(name,origin,JSON.stringify(overrides),next,node))
  } else {
    actions.push(db.prepare("INSERT INTO download_nodes(node,instance,enabled) VALUES(?,'',?)").bind(node,+enabled),
      db.prepare('INSERT INTO node_config(node,name,origin,digest,overrides,desired) VALUES(?,?,?,?,?,?)')
        .bind(node,name,origin,await hash(secret),JSON.stringify(overrides),next))
  }
  if (products!==undefined) {
    check(Array.isArray(products) && products.every(product => matches(product,productName)),400,'无效产品列表')
    actions.push(db.prepare('DELETE FROM node_products WHERE node=?').bind(node),
      db.prepare('INSERT INTO node_products SELECT ?,value FROM json_each(?)').bind(node,JSON.stringify(products)))
  }
  return commit(!prior?'新增节点':prior.enabled!==+enabled?(enabled?'启用节点':'停用节点'):'下发配置',node,actions,{node,secret})
}

async function publish({db,body,method,commit}) {
  const {product,os,arch,version,url,sha256=null,enabled} = body
  const identity = [product,os,arch,version]
  check(identity.every(value => typeof value==='string'),400,'无效版本信息')
  const where = 'WHERE product=? AND os=? AND arch=? AND version=?'
  const stored = await db.prepare(`SELECT * FROM releases ${where}`).bind(...identity).first()
  const target = identity.join('/')
  if (method==='PATCH') {
    check(stored && typeof enabled==='boolean',400,'请指定已有版本及上下架状态')
    return commit(enabled?'上架':'下架',target,[db.prepare(enabled ? `DELETE FROM withdrawn ${where}` :
      'INSERT OR IGNORE INTO withdrawn VALUES(?,?,?,?)').bind(...identity)])
  }
  const row = await db.prepare('SELECT repository FROM products WHERE product=?').bind(product).first()
  check(row && validRelease(body,row.repository),400,'请检查产品、系统、架构、稳定版本、摘要及 GitHub Release 链接')
  check(!stored || (stored.url===url && (!sha256 || !stored.sha256 || sha256===stored.sha256)),409,'已登记的版本不可替换')
  const created = stored?.created ?? Date.now()
  return commit('登记版本',target,[db.prepare(`INSERT INTO releases(product,os,arch,version,url,sha256,created)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET sha256=coalesce(releases.sha256,excluded.sha256)`)
    .bind(...identity,url,sha256,created)],{product,os,arch,version,url,sha256:stored?.sha256 ?? sha256,created})
}

export async function adminRoute(request,env,path) {
  const bearer = await authenticate(request,env,path==='session')
  if (typeof bearer!=='boolean') return bearer
  const db = env.DB
  const method = request.method
  const config = await readConfig(db)
  const {revision,settings} = config
  const token = env.RELEASE_ADMIN_TOKEN
  if (method==='GET') {
    if (path==='logs') return reply({logs:(await db.prepare('SELECT * FROM operations ORDER BY id DESC LIMIT 300').all()).results})
    const githubPath = /^products\/([\w-]+)\/github-releases$/.exec(path)
    if (githubPath) return github(db,githubPath[1])
    check(['status','products','releases','nodes','settings'].includes(path),404,'未知接口')
    if (path==='settings' || path==='status') {
      const secrets = await unseal(token,config.secrets)
      const flags = {turnstileSet:!!secrets.turnstile,hcaptchaSet:!!secrets.hcaptcha}
      const policyReviewed = Object.hasOwn(config.stored,'ipLimit')
      return reply({revision,settings,policyReviewed,...flags,...(path==='status'?await snapshot(db,config):{})})
    }
    return reply({revision,[path]:(await snapshot(db,config))[path]})
  }
  const body = method==='DELETE' || (!request.body && /^nodes\/[\w-]+\/(rotate-secret|rebind)$/.test(path)) ? {} : await bodyOf(request)
  const expected = request.headers.get('If-Match') ?? body.revision
  const compatible = bearer && method==='POST' && (path==='releases' || (path==='nodes' && !body.origin && typeof body.enabled==='boolean' &&
    Object.keys(body).every(key => ['node','enabled'].includes(key))))
  check((expected==null && compatible) || String(revision)===String(expected),409,'配置已更新，请刷新后重试')
  const next = revision+1
  async function commit(action,target,actions,result={}) {
    try {
      await db.batch([
        db.prepare('UPDATE gateway_config SET revision=CASE WHEN revision=? THEN revision+1 ELSE 0 END WHERE id=1').bind(revision),
        ...actions,audit(db,action,target,next)
      ])
    } catch (error) {
      check(!/constraint|SQLITE_CONSTRAINT/i.test(error.message),409,'配置已变更、标识或地址重复、关联无效，请刷新检查')
      throw error
    }
    return reply({...result,revision:next})
  }
  const ctx = {config,db,method,body,commit,token,next}
  if (path==='settings' && ['PUT','PATCH','POST'].includes(method)) return updateSettings(ctx)
  if (path==='releases' && ['POST','PATCH'].includes(method)) return publish(ctx)
  const product = /^products(?:\/([\w-]+))?$/.exec(path)
  if (product && ['POST','PUT','PATCH'].includes(method)) return editProduct(ctx,product[1])
  const node = /^nodes(?:\/([\w-]+)(?:\/(rotate-secret|rebind))?)?$/.exec(path)
  if (node && (node[2] || !node[1] ? method==='POST' : ['PUT','PATCH','DELETE'].includes(method))) {
    return editNode(ctx,node[1],node[2])
  }
  return reply({error:'未知管理操作'},404)
}
