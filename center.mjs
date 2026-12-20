import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { check, Ledger } from './ledger.mjs'
import { Worker } from './worker.mjs'
import { captcha } from './captcha.mjs'
import { publicDownloads } from './local-releases.mjs'
import { enabled } from './releases.mjs'

if (existsSync('.env')) process.loadEnvFile('.env')
const env = process.env
const config = {
  data:resolve(env.DATA_DIR || 'data'), packages:resolve(env.PACKAGES || 'packages'),
  idle:Number(env.IDLE_MS || 900000), interval:Number(env.INTERVAL_MS || 1000),
  concurrency:Number(env.IP_CONCURRENCY || 0), port:Number(env.CENTER_PORT || 8800)
}
for (const key of ['idle','interval','concurrency','port']) {
  check(Number.isSafeInteger(config[key]) && config[key] >= (key==='concurrency'?0:1),500,`配置错误: ${key}`)
}
mkdirSync(config.data,{recursive:true})
mkdirSync(config.packages,{recursive:true})
const ledger = new Ledger(`${config.data}/center.sqlite`, env.IP_LIMIT !== 'false')
const workers = new Map()
const ports = new Set([config.port])
for (const pair of (env.NODE_PORTS || 'east:8801,west:8802').split(',')) {
  const [name, port] = pair.split(':')
  check(/^[a-z][a-z0-9_-]*$/.test(name) && name !== 'center' && !workers.has(name) && !ports.has(+port)
    && Number.isInteger(+port) && +port>0 && +port<65536,500,'节点配置冲突')
  ports.add(+port)
  workers.set(name,new Worker(name,+port,ledger,config))
}

const {keys,verify} = captcha(env)

function catalog() {
  const files = new Map()
  for (const entry of readdirSync(config.packages,{withFileTypes:true})) {
    if (!entry.isFile() || entry.name.startsWith('.')) continue
    const info = statSync(resolve(config.packages,entry.name))
    if (info.size>0) files.set(entry.name,{size:info.size,version:`${info.size}:${Math.floor(info.mtimeMs)}`})
  }
  return files
}

async function issue(body,ip) {
  check(!enabled(env.NODE_CN_ONLY) || env.LOCAL_COUNTRY==='CN',403,'加速节点仅向中国大陆提供服务')
  const {node,file,method,token} = body
  const meta = catalog().get(file)
  check(meta,404,'找不到安装包')
  check(workers.get(node)?.online,503,'所选节点不可用')
  let account = null, proof = null
  if (method === 'account') {
    check(typeof body.account === 'string' && body.account.length,400,'请选择模拟账号')
    account = body.account
  } else {
    check(typeof method === 'string' && Object.hasOwn(keys,method),400,'此验证码未配置')
    check(typeof token === 'string' && token.length>0 && token.length<=8192,400,'请先完成验证码')
    proof = createHash('sha256').update(`${method}:${token}`).digest('hex')
    if (!ledger.db.prepare('SELECT 1 FROM grants WHERE proof=?').get(proof)) await verify(method,token,ip,proof)
  }
  const grant = ledger.issue({node,file,method,account,proof,ip,...meta})
  const worker = workers.get(grant.node)
  check(worker?.online,503,'原节点不可用')
  if (grant.state === 'pending') await worker.deliver(grant)
  const url = `http://127.0.0.1:${worker.port}/d/${grant.id}`
  const remaining = await worker.remaining(grant.id)
  check(remaining>0,409,'链接暂不可用或正等待结算，请稍后重试')
  return {url,node:grant.node,cap:grant.cap,remaining,issued:grant.issued}
}

const page = readFileSync('index.html')
const downloads = publicDownloads({db:ledger.db,packages:config.packages,keys,workers,issue})
const server = createServer(async (req,res) => {
  res.setHeader('Cache-Control','no-store')
  res.setHeader('Content-Type','application/json; charset=utf-8')
  res.setHeader('X-Frame-Options','DENY')
  try {
    check(['127.0.0.1','localhost'].some(host => req.headers.host === `${host}:${config.port}`),403,'非法访问地址')
    check(!req.headers.origin || req.headers.origin === `http://${req.headers.host}`,403,'来源不匹配')
    if (await downloads(req,res)) return
    if (req.method === 'GET' && req.url === '/') {
      res.setHeader('Content-Type','text/html; charset=utf-8')
      return res.end(page)
    }
    if (req.method === 'GET' && req.url === '/api/catalog') {
      return res.end(JSON.stringify({keys,files:Object.fromEntries(catalog()),accounts:ledger.db.prepare('SELECT * FROM balances').all(),
        limited:ledger.limited,nodes:[...workers.values()].filter(worker => worker.online).map(worker => worker.name)}))
    }
    if (req.method === 'POST' && req.url === '/api/issue') {
      check(req.headers['content-type']?.split(';')[0]==='application/json',415,'需要 JSON')
      let raw = ''
      req.setEncoding('utf8')
      for await (const part of req) {
        raw += part
        check(raw.length<=16384,413,'请求过大')
      }
      const input = JSON.parse(raw)
      check(input && typeof input==='object' && !Array.isArray(input),400,'一次仅能申请一个文件')
      return res.end(JSON.stringify(await issue(input,req.socket.remoteAddress)))
    }
    res.writeHead(404).end()
  } catch (error) {
    res.statusCode = error.status ?? (error instanceof SyntaxError ? 400 : 503)
    if (error.retry) res.setHeader('Retry-After',error.retry)
    if (!error.status) console.error(error.message)
    res.end(JSON.stringify({error:error.status ? error.message : '请求失败，请稍后重试',retry:error.retry}))
  }
})

server.listen(config.port,'127.0.0.1',() => {
  for (const worker of workers.values()) worker.start()
  setInterval(() => { for (const worker of workers.values()) worker.reconcile() },1000)
  console.log(`http://127.0.0.1:${config.port} IP_LIMIT=${ledger.limited} interval=${config.interval}ms`)
})

if (process.send) {
  process.on('message', action => {
    if (action === 'stats') {
      for (const worker of workers.values()) worker.send({op:'stats'})
      process.send([...workers.values()].map(worker => ({pid:worker.child.pid,...worker.metrics,...worker.stats})))
    }
    if (action === 'stop') process.exit(0)
  })
  process.on('disconnect',() => process.exit(0))
}
