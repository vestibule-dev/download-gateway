import { architectures, systems, fromRequest, selectRelease } from './public/platform.mjs'
import { restrictCatalog } from './mirrors.mjs'

const slug = /^[a-z0-9][a-z0-9_-]{0,63}$/
const stable = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/
const headers = {
  'Cache-Control':'private, no-store',
  'Accept-CH':'Sec-CH-UA-Platform, Sec-CH-UA-Arch, Sec-CH-UA-Bitness, Sec-CH-UA-WoW64',
  'Referrer-Policy':'no-referrer',
  'X-Content-Type-Options':'nosniff'
}
const json = (body,status=200) => Response.json(body,{status,headers})
const redirect = location => new Response(null,{status:302,headers:{...headers,Location:location}})

export function enabled(value) {
  return value!==false && value!=='false'
}

export function validRelease(input,repository) {
  if (!input || typeof input!=='object' || Array.isArray(input)) return false
  const {product,os,arch,version,url,sha256} = input
  if (typeof product!=='string' || !slug.test(product) || typeof os!=='string' || !Object.hasOwn(systems,os)
    || typeof arch!=='string' || !Object.hasOwn(architectures,arch)
    || typeof version!=='string' || !stable.test(version)) return false
  if (sha256!=null && (typeof sha256!=='string' || !/^[a-f0-9]{64}$/.test(sha256))) return false
  if (typeof url!=='string' || url.length>2048 || !/^[\w.-]+\/[\w.-]+$/.test(repository)) return false
  const prefix = `https://github.com/${repository}/releases/download/`
  if (!url.startsWith(prefix) || !URL.canParse(url) || new URL(url).href!==url) return false
  const parts = url.slice(prefix.length).split('/')
  return parts.length===2 && parts.every(part => /^(?:[\w.+~-]|%[a-fA-F0-9]{2})+$/.test(part)
    && !/%(?:00|0a|0d|2f|5c|25)/i.test(part))
}

function compare(left,right) {
  const first = left.version.split('.').map(Number)
  const second = right.version.split('.').map(Number)
  return second[0]-first[0] || second[1]-first[1] || second[2]-first[2]
}

async function publish(request,env) {
  if (!env.RELEASE_ADMIN_TOKEN || !env.GITHUB_REPOSITORY) return json({error:'发布接口未启用'},503)
  if (request.headers.get('authorization')!==`Bearer ${env.RELEASE_ADMIN_TOKEN}`) return json({error:'禁止发布'},403)
  if (request.headers.get('content-type')?.split(';')[0]!=='application/json') return json({error:'需要 JSON'},415)
  const raw = await request.text()
  if (raw.length>4096) return json({error:'发布信息过长'},413)
  let input
  try { input = JSON.parse(raw) } catch { return json({error:'无效 JSON'},400) }
  if (!validRelease(input,env.GITHUB_REPOSITORY)) return json({error:'请检查产品、系统、架构、稳定版本、摘要及 GitHub Release 链接'},400)
  const {product,os,arch,version,url,sha256=null} = input
  const identity = [product,os,arch,version]
  await env.DB.prepare(`INSERT INTO releases(product,os,arch,version,url,sha256,created)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`).bind(...identity,url,sha256,Date.now()).run()
  const stored = await env.DB.prepare(`SELECT * FROM releases WHERE product=? AND os=? AND arch=? AND version=?`).bind(...identity).first()
  if (stored.url!==url || (sha256 && stored.sha256 && stored.sha256!==sha256)) return json({error:'已发布的同版本包不可替换'},409)
  if (sha256 && !stored.sha256) {
    const updated = await env.DB.prepare(`UPDATE releases SET sha256=? WHERE product=? AND os=? AND arch=? AND version=? AND sha256 IS NULL RETURNING *`)
      .bind(sha256,...identity).first()
    if (!updated) return json({error:'发布记录已更新，请重试'},409)
    return json(updated)
  }
  return json(stored)
}

export async function releaseRoute(request,env,page,mirror) {
  const {pathname,searchParams} = new URL(request.url)
  if (pathname==='/api/admin/releases') {
    if (request.method!=='POST') return json({error:'仅支持 POST'},405)
    return publish(request,env)
  }
  if (!['/download','/github','/api/releases','/api/public/issue'].includes(pathname)) return null
  const issue = pathname==='/api/public/issue'
  if (request.method!==(issue?'POST':'GET')) return json({error:'方法不允许'},405)
  const mainland = request.cf?.country==='CN'
  const allowNodes = mainland || !enabled(env.NODE_CN_ONLY)
  if (issue && !allowNodes) return json({error:'加速节点仅向中国大陆提供服务'},403)
  const product = searchParams.get('product') ?? env.DEFAULT_PRODUCT ?? 'client'
  const version = searchParams.get('version')
  const hints = fromRequest(request.headers)
  const os = searchParams.get('os') ?? hints.os
  const arch = searchParams.get('arch') ?? hints.arch
  if (!slug.test(product) || (os!==null && !Object.hasOwn(systems,os)) ||
    (arch!==null && !Object.hasOwn(architectures,arch)) || (version!==null && !stable.test(version))) {
    return json({error:'无效下载参数'},400)
  }
  const {results} = await env.DB.prepare('SELECT * FROM releases WHERE product=?').bind(product).all()
  const rows = results.sort(compare)
  const latest = new Map()
  for (const row of rows) {
    const key = `${row.os}:${row.arch}`
    row.latest = !latest.has(key)
    latest.set(key,true)
  }
  const match = selectRelease(rows,{os,arch,version})
  if (issue || pathname==='/api/releases') {
    if (issue && (!match?.sha256 || !version || !mirror)) return json({error:'暂无可用镜像'},404)
    let catalog = {keys:{},available:{}}
    if (allowNodes && mirror) {
      try {
        const selected = issue ? [match] : rows
        catalog = restrictCatalog(await mirror.catalog(selected),selected,request.cf?.country,env.NODE_REGIONS)
      } catch {
        if (issue) return json({error:'镜像目录暂不可用'},503)
      }
    }
    if (!issue) return json({product,os,arch,version,mainland,rows,mirror:catalog})
    let input
    try {input = await request.json()} catch {return json({error:'无效 JSON'},400)}
    if (!catalog.available[match.sha256]?.includes(input?.node)) return json({error:'该节点暂不可用'},403)
    if (!Object.hasOwn(catalog.keys,input.method) || typeof input.token!=='string' || !input.token || input.token.length>8192) {
      return json({error:'请完成验证码'},400)
    }
    try {return await mirror.issue(request,match,input)} catch (error) {
      if (error.status) throw error
      return json({error:'节点暂不可用'},503)
    }
  }
  if (!mainland && enabled(env.OVERSEAS_REDIRECT)) {
    if (match) return redirect(match.url)
    const repo = env.GITHUB_REPOSITORY
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return json({error:'未配置 GitHub 仓库'},503)
    return redirect(`https://github.com/${repo}/releases`)
  }
  if (pathname==='/github') {
    if (match) return redirect(match.url)
    if (version || (searchParams.has('os') && searchParams.has('arch'))) return json({error:'未找到指定安装包'},404)
  }
  const html = await page()
  return new Response(html,{headers:{...headers,'Content-Type':'text/html; charset=utf-8','X-Frame-Options':'DENY'}})
}
