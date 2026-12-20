import edge from '../edge.mjs'

export function onRequest({request,env}) {
  if (env.CENTER) return env.CENTER.fetch(request)
  return edge.fetch(request,env)
}
