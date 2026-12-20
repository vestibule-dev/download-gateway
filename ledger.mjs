import { DatabaseSync } from 'node:sqlite'
import { randomBytes } from 'node:crypto'

export function check(condition, status, message, retry) {
  if (!condition) throw Object.assign(new Error(message), { status, retry })
}

export function openStore(path) {
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000')
  return db
}

export function atomic(db, action) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = action()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export class Ledger {
  constructor(path, limited = true) {
    this.limited = limited
    this.db = openStore(path)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS accounts(name TEXT PRIMARY KEY, balance INTEGER NOT NULL);
      INSERT OR IGNORE INTO accounts VALUES ('alice',524288000),('bob',5242880),('debt',-1048576),('zero',0);
      CREATE TABLE IF NOT EXISTS grants(
        id TEXT PRIMARY KEY, ip TEXT NOT NULL, account TEXT REFERENCES accounts(name),
        method TEXT NOT NULL, proof TEXT UNIQUE, node TEXT NOT NULL, file TEXT NOT NULL,
        version TEXT NOT NULL, size INTEGER NOT NULL, cap INTEGER NOT NULL, issued INTEGER NOT NULL,
        state TEXT NOT NULL, event TEXT UNIQUE, used INTEGER, lost INTEGER, ended INTEGER, reason TEXT, settled INTEGER);
      CREATE INDEX IF NOT EXISTS rate ON grants(ip,issued);
      CREATE INDEX IF NOT EXISTS holds ON grants(account,file,version) WHERE state!='closed';
      CREATE INDEX IF NOT EXISTS delivery ON grants(state) WHERE state='pending';
      CREATE VIEW IF NOT EXISTS balances AS SELECT name,balance,
        balance-coalesce((SELECT sum(cap) FROM grants WHERE account=name AND state!='closed'),0) available FROM accounts;
    `)
  }

  issue({ip, account = null, method, proof = null, node, file, version, size}, now = Date.now()) {
    return atomic(this.db, () => {
      const prior = account ? this.db.prepare(`SELECT * FROM grants WHERE account=? AND file=? AND version=? AND state!='closed'`).get(account,file,version)
        : this.db.prepare('SELECT * FROM grants WHERE proof=?').get(proof)
      if (prior) {
        check(prior.file === file && prior.version === version && prior.state !== 'closed',409,'验证已使用')
        return prior
      }
      if (account) {
        const user = this.db.prepare('SELECT available FROM balances WHERE name=?').get(account)
        check(user,403,'模拟账号不存在')
        check(user.available >= 0,402,'可用余额为负，请使用验证码')
      }
      if (this.limited) {
        const times = this.db.prepare('SELECT issued FROM grants WHERE ip=? AND issued>? ORDER BY issued DESC LIMIT 50').all(ip,now-86400000)
        let retry = 0
        for (const [limit, window] of [[5,60000],[20,3600000],[50,86400000]]) {
          if (times.length >= limit) retry = Math.max(retry,times[limit-1].issued+window-now)
        }
        check(!retry,429,'签发次数已达上限',Math.ceil(retry/1000))
      }
      check(Number.isSafeInteger(size*3) && size > 0,400,'文件大小不合法')
      const id = randomBytes(32).toString('hex')
      this.db.prepare(`INSERT INTO grants(id,ip,account,method,proof,node,file,version,size,cap,issued,state)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,'pending')`).run(id,ip,account,method,proof,node,file,version,size,size*3,now)
      return this.db.prepare('SELECT * FROM grants WHERE id=?').get(id)
    })
  }

  settle(node, record) {
    const {id, event, used, lost, ended, reason} = record
    return atomic(this.db, () => {
      const grant = this.db.prepare('SELECT * FROM grants WHERE id=?').get(id)
      check(grant && grant.node === node,403,'节点不匹配')
      check(event === `${node}:${id}` && [used,lost,ended].every(value => Number.isSafeInteger(value) && value >= 0)
        && used+lost <= grant.cap && ['exhausted','idle','unused','unavailable'].includes(reason),400,'结算数据错误')
      if (grant.state === 'closed') {
        check(['event','used','lost','ended','reason'].every(key => grant[key] === record[key]),409,'结算冲突')
        return
      }
      this.db.prepare(`UPDATE grants SET state='closed',event=?,used=?,lost=?,ended=?,reason=?,settled=? WHERE id=?`)
        .run(event,used,lost,ended,reason,Date.now(),id)
      if (grant.account) this.db.prepare('UPDATE accounts SET balance=balance-? WHERE name=?').run(used,grant.account)
    })
  }
}
