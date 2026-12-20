import { releaseRoute } from './releases.mjs'
import { boundMirrors } from './mirrors.mjs'

export default {
  async fetch(request,env) {
    const url = new URL(request.url)
    if (['/','/index.html','/download/'].includes(url.pathname)) {
      url.pathname = '/download'
      return Response.redirect(url.href,302)
    }
    const page = async () => {
      const asset = await env.ASSETS.fetch(new URL('/',url))
      if (!asset.ok) throw Error('下载页不可用')
      return asset.body
    }
    const response = await releaseRoute(request,env,page,boundMirrors(env.MIRROR_SERVICE))
    if (response) return response
    if (url.pathname.startsWith('/api/')) return new Response(null,{status:404})
    if (['/download.mjs','/platform.mjs'].includes(url.pathname)) return env.ASSETS.fetch(request)
    return new Response(null,{status:404})
  }
}
