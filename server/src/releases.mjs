import { architectures, systems, fromRequest, selectRelease } from '../public/platform.mjs'
import { allows,readConfig } from './config.mjs'
import { gateway } from './authorization.mjs'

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
  try { decodeURIComponent(url) } catch { return false }
  return parts.length===2 && parts.every(part => /^(?:[\w.+~-]|%[a-fA-F0-9]{2})+$/.test(part)
    && !/%(?:00|0a|0d|2f|5c|25)/i.test(part))
}

function compare(left,right) {
  const first = left.version.split('.').map(Number)
  const second = right.version.split('.').map(Number)
  return second[0]-first[0] || second[1]-first[1] || second[2]-first[2]
}

export async function releaseRoute(request,env,page) {
  const {pathname,searchParams} = new URL(request.url)
  if (!['/download','/github','/api/releases','/api/public/issue'].includes(pathname)) return null
  const issue = pathname==='/api/public/issue'
  if (request.method!==(issue?'POST':'GET')) return json({error:'方法不允许'},405)
  const mainland = request.cf?.country==='CN'
  const config = await readConfig(env.DB)
  const allowNodes = allows(config.settings.regions,request.cf?.country)
  if (issue && !allowNodes) return json({error:'当前地区不可使用下载节点'},403)
  const product = searchParams.get('product') ?? (await env.DB.prepare('SELECT product FROM products WHERE is_default=1').first())?.product
  if (!product) return json({error:'尚未设置默认产品'},404)
  const version = searchParams.get('version')
  const hints = fromRequest(request.headers)
  const os = searchParams.get('os') ?? hints.os
  const arch = searchParams.get('arch') ?? hints.arch
  if (!slug.test(product) || (os!==null && !Object.hasOwn(systems,os)) ||
    (arch!==null && !Object.hasOwn(architectures,arch)) || (version!==null && !stable.test(version))) {
    return json({error:'无效下载参数'},400)
  }
  const entry = await env.DB.prepare('SELECT * FROM products WHERE product=? AND enabled=1').bind(product).first()
  if (!entry) return json({error:'产品不存在或已停用'},404)
  const {results} = await env.DB.prepare('SELECT * FROM published WHERE product=?').bind(product).all()
  const rows = results.sort(compare)
  const latest = new Map()
  for (const row of rows) {
    const key = `${row.os}:${row.arch}`
    row.latest = !latest.has(key)
    latest.set(key,true)
  }
  const match = selectRelease(rows,{os,arch,version})
  if (issue || pathname==='/api/releases') {
    if (issue && (!match?.sha256 || !version)) return json({error:'暂无可用镜像'},404)
    const mirror = gateway(env,config,request.cf?.country)
    let catalog = {keys:{},available:{},nodeNames:{}}
    if (allowNodes) {
      try {
        const selected = issue ? [match] : rows
        catalog = await mirror.catalog(selected)
      } catch {
        if (issue) return json({error:'镜像目录暂不可用'},503)
      }
    }
    if (!issue) return json({product,name:entry.name,os,arch,version,mainland,rows,mirror:catalog})
    let input
    try {input = await request.json()} catch {return json({error:'无效 JSON'},400)}
    const nodes = catalog.available[match.sha256] ?? []
    if (!input || !nodes.length || (input.node!=='' && !nodes.includes(input.node))) return json({error:'该节点暂不可用'},403)
    if (!Object.hasOwn(catalog.keys,input.method) || typeof input.token!=='string' || !input.token || input.token.length>8192) {
      return json({error:'请完成验证码'},400)
    }
    try {return await mirror.issue(request,match,input)} catch (error) {
      if (error.status) throw error
      return json({error:'节点暂不可用'},503)
    }
  }
  if (!mainland && config.settings.redirect) {
    if (match) return redirect(match.url)
    const repo = entry.repository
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
