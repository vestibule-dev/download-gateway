export function restrictCatalog(catalog,rows,country,regions) {
  const keys = {}
  const available = Object.create(null)
  for (const name of ['turnstile','hcaptcha']) {
    const key = catalog?.keys?.[name]
    if (typeof key==='string' && key) keys[name] = key
  }
  if (!Object.keys(keys).length) return {keys,available}
  const rules = regions ? JSON.parse(regions) : null
  for (const row of rows) {
    if (!row.sha256) continue
    const nodes = catalog?.available?.[row.sha256]
    if (!Array.isArray(nodes)) continue
    const allowed = nodes.filter(name => {
      if (typeof name!=='string' || !/^[a-z][a-z0-9_-]*$/.test(name)) return false
      if (!rules) return true
      const countries = rules[name]
      return Array.isArray(countries) && countries.includes(country)
    })
    if (allowed.length) available[row.sha256] = [...new Set(allowed)]
  }
  return {keys,available}
}

export function boundMirrors(service) {
  if (!service) return undefined
  return {
    async catalog(rows) {
      if (!rows.length) return null
      const url = new URL('https://mirror.internal/catalog')
      url.searchParams.set('product',rows[0].product)
      const response = await service.fetch(new Request(url,{signal:AbortSignal.timeout(3000)}))
      if (!response.ok) throw Error('镜像目录暂不可用')
      return response.json()
    },
    async issue(request,row,input) {
      const {product,os,arch,version,sha256} = row
      const {node,method,token} = input
      const response = await service.fetch(new Request('https://mirror.internal/issue',{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({product,os,arch,version,sha256,node,method,token,
          country:request.cf?.country,ip:request.headers.get('CF-Connecting-IP')})
      }))
      const reply = await response.json()
      if (!response.ok) return Response.json({error:reply.error || '领取失败'},{status:response.status})
      if (reply.node!==node || !URL.canParse(reply.url) || new URL(reply.url).protocol!=='https:') {
        throw Error('节点返回无效下载地址')
      }
      return Response.json({url:reply.url,node},{headers:{'Cache-Control':'private, no-store'}})
    }
  }
}
