import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { resolve } from 'node:path'
import { atomic, check, openStore } from './ledger.mjs'

export class Worker {
  constructor(name, port, ledger, options) {
    this.name = name
    this.port = port
    this.options = options
    this.ledger = ledger
    this.waiting = new Map()
    this.queue = []
    this.metrics = { commits: 0, queueMs: 0, maxMs: 0 }
    this.db = openStore(`${options.data}/${name}.sqlite`)
    this.db.exec(`CREATE TABLE IF NOT EXISTS links(
      id TEXT PRIMARY KEY, file TEXT, size INTEGER, version TEXT, modified INTEGER,
      used INTEGER DEFAULT 0, lost INTEGER DEFAULT 0, ceiling INTEGER DEFAULT 0,
      deadline INTEGER, ended INTEGER DEFAULT 0, reason TEXT DEFAULT '', ack INTEGER DEFAULT 0,
      CHECK(used>=0 AND lost>=0 AND used+lost<=ceiling AND ceiling<=3*size));
      CREATE INDEX IF NOT EXISTS pending ON links(ended) WHERE ack=0;
    `)
    this.update = this.db.prepare(`UPDATE links SET used=?,lost=?,ceiling=?,deadline=?,ended=?,reason=?
      WHERE id=? AND ended=0 AND used<=? AND lost=?`)
  }

  start() {
    const { packages, idle, interval, concurrency } = this.options
    this.child = spawn(resolve(process.platform === 'win32' ? 'gateway.exe' : 'gateway'), [], {
      env: { SystemRoot: process.env.SystemRoot, NODE_SIMULATION:'1', PACKAGES: packages, NODE_PORT: this.port,
        NODE_CN_ONLY:process.env.NODE_CN_ONLY, NODE_COUNTRY_DB:process.env.NODE_COUNTRY_DB,
        LOCAL_COUNTRY:process.env.LOCAL_COUNTRY, NODE_TRUSTED_PROXY:process.env.NODE_TRUSTED_PROXY,
        IP_CONCURRENCY: concurrency, IDLE_MS: idle, INTERVAL_MS: interval },
      stdio: ['pipe','pipe','inherit'], windowsHide: true
    })
    this.child.stdin.on('error', error => console.error(this.name,error.message))
    this.child.on('error', error => console.error(this.name,error.message))
    this.child.on('close', () => {
      this.online = false
      this.flush()
      for (const pending of this.waiting.values()) pending.reject(new Error('节点离线'))
      this.waiting.clear()
      if (!this.stopped) setTimeout(() => this.start(),1000)
    })
    createInterface({ input: this.child.stdout }).on('line', line => {
      const message = JSON.parse(line)
      switch (message.op) {
        case 'ready':
          this.db.exec('UPDATE links SET lost=ceiling-used WHERE ended=0 AND ceiling>used+lost')
          this.online = true
          for (const row of this.db.prepare('SELECT * FROM links WHERE ended=0').all()) this.send({ op:'add', ...row })
          this.reconcile()
          break
        case 'added':
          this.waiting.get(message.id)?.resolve()
          this.waiting.delete(message.id)
          break
        case 'remaining':
          this.waiting.get(`inspect:${message.id}`)?.resolve(message.remaining)
          break
        case 'save':
          if (!this.queue.length) setImmediate(() => this.flush())
          this.queue.push({ ...message, time: performance.now() })
          break
        case 'stats': this.stats = message
      }
    })
  }

  send(message) {
    if (this.online) this.child.stdin.write(JSON.stringify(message)+'\n')
  }

  async remaining(id) {
    check(this.online,503,'节点离线')
    const key = `inspect:${id}`
    if (this.waiting.has(key)) return this.waiting.get(key).promise
    const pending = Promise.withResolvers()
    this.waiting.set(key,pending)
    const timer = setTimeout(() => pending.reject(new Error('额度查询超时')),4000)
    this.send({op:'inspect',id})
    try {
      return await pending.promise
    } finally {
      clearTimeout(timer)
      if (this.waiting.get(key)===pending) this.waiting.delete(key)
    }
  }

  flush() {
    const batch = this.queue.splice(0)
    if (!batch.length) return
    let ok = false
    try {
      atomic(this.db, () => {
        for (const {state} of batch) {
          const {id, used, lost, ceiling, deadline, ended, reason} = state
          check(this.update.run(used,lost,ceiling,deadline,ended,reason,id,used,lost).changes,409,'无效节点进度')
        }
      })
      ok = true
    } catch (error) { console.error(this.name,error.message) }
    for (const {seq,time} of batch) {
      const elapsed = performance.now()-time
      this.metrics.queueMs += elapsed
      this.metrics.maxMs = Math.max(this.metrics.maxMs,elapsed)
      this.metrics.commits++
      this.send({ op:'ack',seq,ok })
    }
    if (ok && batch.some(msg => msg.state.ended)) this.report()
  }

  report() {
    for (const row of this.db.prepare('SELECT * FROM links WHERE ack=0 AND ended>0').all()) {
      try {
        this.ledger.settle(this.name,{...row,event:`${this.name}:${row.id}`})
        this.db.prepare('UPDATE links SET ack=1 WHERE id=?').run(row.id)
        this.send({op:'drop',id:row.id})
      } catch (error) { console.error('结算待重试',this.name,error.message) }
    }
  }

  reconcile() {
    this.report()
    if (!this.online) return
    for (const grant of this.ledger.db.prepare(`SELECT * FROM grants WHERE state='pending' AND node=?`).all(this.name)) {
      this.deliver(grant).catch(error => console.error('授权待重试',error.message))
    }
  }

  async deliver(grant) {
    check(this.online,503,'原节点暂时离线')
    const { id,file,size,version,issued } = grant
    if (this.waiting.has(id)) return this.waiting.get(id).promise
    const modified = Number(version.split(':')[1])
    this.db.prepare(`INSERT OR IGNORE INTO links(id,file,size,version,modified,deadline) VALUES(?,?,?,?,?,?)`)
      .run(id,file,size,version,modified,issued+this.options.idle)
    const row = this.db.prepare('SELECT * FROM links WHERE id=?').get(id)
    check(!row.ended,409,'原链接已关闭，等待结算')
    const pending = Promise.withResolvers()
    this.waiting.set(id,pending)
    const timer = setTimeout(() => pending.reject(new Error('授权超时')),5000)
    this.send({op:'add',...row})
    try {
      await pending.promise
      this.ledger.db.prepare(`UPDATE grants SET state='active' WHERE id=? AND state='pending'`).run(id)
    } finally {
      clearTimeout(timer)
      if (this.waiting.get(id) === pending) this.waiting.delete(id)
    }
  }
}
