import { releaseRoute } from './releases.mjs'
import { boundMirrors } from './mirrors.mjs'
import { adminRoute, expirePending, failure, gateway, nodeRoute, reply } from './authorization.mjs'
export { Authority } from './authorization.mjs'

export default {
  async scheduled(event,env) {
    await expirePending(env)
  },
  async fetch(request,env) {
    try {
      return await route(request,env)
    } catch (error) { return failure(error) }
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
    if (['/api/admin/status','/api/admin/nodes'].includes(path)) return adminRoute(request,env,path)
    if (path==='/admin' || path==='/admin.mjs') return env.ASSETS.fetch(request)
    if (['/','/index.html','/download/'].includes(url.pathname)) {
      url.pathname = '/download'
      return Response.redirect(url.href,302)
    }
    const page = async () => {
      const asset = await env.ASSETS.fetch(new URL('/',url))
      if (!asset.ok) throw Error('下载页不可用')
      return asset.body
    }
    const mirror = env.AUTHORITY ? gateway(env) : boundMirrors(env.MIRROR_SERVICE)
    const response = await releaseRoute(request,env,page,mirror)
    if (response) return response
    if (url.pathname.startsWith('/api/')) return new Response(null,{status:404})
    if (['/download.mjs','/platform.mjs'].includes(url.pathname)) return env.ASSETS.fetch(request)
    return new Response(null,{status:404})
}
