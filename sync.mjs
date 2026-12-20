import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { pathToFileURL } from 'node:url'
import { openStore } from './ledger.mjs'
import { validRelease } from './releases.mjs'

export async function syncAsset(row,repository,packages,db,request=fetch) {
  if (!validRelease(row,repository) || !row.sha256) throw Error('需要指定仓库的 Release 链接和 SHA-256')
  const file = join(packages,`${row.sha256}.bin`)
  const temporary = join(packages,`.${randomUUID()}.part`)
  const present = existsSync(file)
  try {
    if (!present) {
      const response = await request(row.url,{signal:AbortSignal.timeout(1800000)})
      if (response.status!==200 || !response.body) throw Error(`GitHub HTTP ${response.status}`)
      await pipeline(response.body,createWriteStream(temporary,{flags:'wx'}))
    }
    const hash = createHash('sha256')
    for await (const bytes of createReadStream(present?file:temporary)) hash.update(bytes)
    if (hash.digest('hex')!==row.sha256) throw Error('安装包校验失败')
    if (!present) renameSync(temporary,file)
    const info = statSync(file)
    db.prepare('INSERT OR REPLACE INTO mirrors(sha256,size,modified) VALUES(?,?,?)').run(row.sha256,info.size,info.mtimeMs)
  } finally {
    rmSync(temporary,{force:true})
  }
}

async function main() {
  if (existsSync('.env')) process.loadEnvFile('.env')
  const env = process.env
  const product = process.argv[2] || env.DEFAULT_PRODUCT || 'client'
  const packages = resolve(env.PACKAGES || 'packages')
  const data = resolve(env.DATA_DIR || 'data')
  mkdirSync(packages,{recursive:true})
  mkdirSync(data,{recursive:true})
  const db = openStore(join(data,'center.sqlite'))
  db.exec(readFileSync('releases.sql','utf8'))
  const origin = env.RELEASE_ORIGIN || `http://127.0.0.1:${env.CENTER_PORT || 8800}`
  if (env.RELEASE_ORIGIN && new URL(origin).protocol!=='https:') throw Error('远端发布中心须使用 HTTPS')
  const response = await fetch(new URL(`/api/releases?product=${encodeURIComponent(product)}`,origin))
  if (!response.ok) throw Error(`发布中心 HTTP ${response.status}`)
  const {rows} = await response.json()
  for (const row of rows) {
    if (!row.latest || !row.sha256) continue
    await syncAsset(row,env.GITHUB_REPOSITORY,packages,db)
    db.prepare('INSERT OR IGNORE INTO releases(product,os,arch,version,url,sha256,created) VALUES(?,?,?,?,?,?,?)')
      .run(product,row.os,row.arch,row.version,row.url,row.sha256,row.created)
    console.log('已校验',row.product,row.os,row.arch,row.version)
  }
  db.close()
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) await main()
