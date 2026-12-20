import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { releaseRoute } from './releases.mjs'

const assets = new Map(['/platform.mjs','/download.mjs'].map(path => [path,readFileSync(`public${path}`)]))
const html = readFileSync('public/index.html')

export function localDatabase(db) {
  db.exec(readFileSync('releases.sql','utf8'))
  return {
    prepare(sql) {
      const statement = db.prepare(sql)
      return {
        bind(...args) {
          return {
            run:() => statement.run(...args),
            first:() => statement.get(...args),
            all:() => ({results:statement.all(...args)})
          }
        }
      }
    }
  }
}

export function publicDownloads({db,packages,keys,workers,issue}) {
  const DB = localDatabase(db)
  const env = {...process.env,DB}
  const ready = row => {
    if (!row.sha256) return false
    const file = join(packages,`${row.sha256}.bin`)
    const info = statSync(file,{throwIfNoEntry:false})
    if (!info?.isFile()) return false
    const record = db.prepare('SELECT * FROM mirrors WHERE sha256=?').get(row.sha256)
    return record && record.size===info.size && record.modified===info.mtimeMs
  }
  const mirror = {
    catalog(rows) {
      const nodes = [...workers.values()].filter(worker => worker.online).map(worker => worker.name)
      return {keys,available:Object.fromEntries(rows.filter(ready).map(row => [row.sha256,nodes]))}
    },
    async issue(request,row,input) {
      if (!ready(row)) return Response.json({error:'镜像尚未就绪'},{status:404})
      const grant = await issue({method:input.method,token:input.token,node:input.node,file:`${row.sha256}.bin`},request.ip)
      return Response.json(grant)
    }
  }
  return async function handle(req,res) {
    const url = new URL(`http://${req.headers.host}${req.url}`)
    if (assets.has(url.pathname)) {
      res.setHeader('Content-Type','text/javascript; charset=utf-8')
      res.end(assets.get(url.pathname))
      return true
    }
    if (!['/download','/github','/api/releases','/api/admin/releases','/api/public/issue'].includes(url.pathname)) return false
    const init = {method:req.method,headers:req.headers}
    if (req.method==='POST') {
      const chunks = []
      let size = 0
      for await (const part of req) {
        size += part.length
        if (size>16384) {res.writeHead(413).end();return true}
        chunks.push(part)
      }
      init.body = Buffer.concat(chunks)
    }
    const request = new Request(url,init)
    request.ip = req.socket.remoteAddress
    request.cf = {country:env.LOCAL_COUNTRY}
    const response = await releaseRoute(request,env,() => html,mirror)
    res.writeHead(response.status,Object.fromEntries(response.headers))
    res.end(Buffer.from(await response.arrayBuffer()))
    return true
  }
}
