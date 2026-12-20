import { releaseRoute } from './releases.mjs'
import { adminRoute } from './admin.mjs'
import { expirePending, failure, nodeRoute, reply } from './authorization.mjs'
import { audit } from './config.mjs'
export { Authority } from './authorization.mjs'

export default {
  async scheduled(event,env) {
    await expirePending(env)
    await env.DB.batch(['admin_sessions','login_limits'].map(table =>
      env.DB.prepare(`DELETE FROM ${table} WHERE expires<=?`).bind(Date.now())))
  },
  async fetch(request,env) {
    try {
      return await route(request,env)
    } catch (error) {
      if (!error.status || error.status>=500) {
        const area = new URL(request.url).pathname.split('/')[2]
        try { await audit(env.DB,'服务异常',['admin','node','public'].includes(area)?area:'下载').run() } catch {}
      }
      return failure(error)
    }
  }
}

async function route(request,env) {
    const url = new URL(request.url)
    const path = url.pathname
    if (request.body && path.startsWith('/api/')) {
      const limit = path==='/api/node/heartbeat' ? 1048576 : 16384
      const reader = request.clone().body.getReader()
      let size = 0
      for (;;) {
        const {done,value} = await reader.read()
        if (done) break
        size += value.byteLength
        if (size>limit) {
          reader.cancel()
          return reply({error:'请求过大'},413)
        }
      }
    }
    if (path.startsWith('/api/node/')) return nodeRoute(request,env,path.slice('/api/node/'.length))
    if (path.startsWith('/api/admin/')) return adminRoute(request,env,path.slice('/api/admin/'.length))
    if (['/admin','/admin.mjs','/admin.css'].includes(path)) {
      const asset = await env.ASSETS.fetch(request)
      const response = new Response(asset.body,asset)
      response.headers.set('Content-Security-Policy',"default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'")
      response.headers.set('Cache-Control','no-store')
      response.headers.set('Referrer-Policy','no-referrer')
      return response
    }
    if (['/','/index.html','/download/'].includes(url.pathname)) {
      url.pathname = '/download'
      return Response.redirect(url.href,302)
    }
    const page = async () => {
      const asset = await env.ASSETS.fetch(new URL('/',url))
      if (!asset.ok) throw Error('下载页不可用')
      return asset.body
    }
    const response = await releaseRoute(request,env,page)
    if (response) return response
    if (url.pathname.startsWith('/api/')) return new Response(null,{status:404})
    if (['/download.mjs','/platform.mjs','/challenges.mjs'].includes(url.pathname)) return env.ASSETS.fetch(request)
    return new Response(null,{status:404})
}
