import edge from '../edge.mjs'

export function onRequest({request,env}) {
  return edge.fetch(request,env)
}
