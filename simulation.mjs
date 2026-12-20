import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, openSync, ftruncateSync, closeSync, linkSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'

export async function until(probe, timeout = 10000) {
  const end = Date.now()+timeout
  while (Date.now()<end) {
    const result = await probe()
    if (result) return result
    await delay(25)
  }
  throw Error('simulation timed out')
}

export async function simulate({interval=100,idle=3000,limited=false,count=10,size=1048576,nodes='east:18801,west:18802'}={}) {
  mkdirSync('data',{recursive:true})
  const dir = mkdtempSync(resolve('data','sim-'))
  const files = `${dir}/packages`
  mkdirSync(files)
  const handle = openSync(`${files}/0.bin`,'w')
  ftruncateSync(handle,size)
  closeSync(handle)
  for (let index=1;index<count;index++) linkSync(`${files}/0.bin`,`${files}/${index}.bin`)
  const child = fork('center.mjs',[],{env:{...process.env,CENTER_PORT:18800,NODE_PORTS:nodes,
    IP_LIMIT:String(limited),INTERVAL_MS:interval,IDLE_MS:idle,DATA_DIR:dir,PACKAGES:files,IP_CONCURRENCY:0},windowsHide:true})
  const stop = async () => {
    if (!child.connected) return
    const stopped = once(child,'exit')
    child.send('stop')
    await stopped
  }
  const stats = async () => {
    const reply = once(child,'message')
    child.send('stats')
    return (await reply)[0]
  }
  const api = 'http://127.0.0.1:18800/api'
  const catalog = async () => (await fetch(`${api}/catalog`)).json()
  const issue = async (index,account='alice',node='east') => {
    const response = await fetch(`${api}/issue`,{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({node,method:'account',account,file:`${index}.bin`})})
    return {status:response.status,...await response.json()}
  }
  try {
    await until(async () => {
      if (!child.connected) throw Error('center exited')
      try {return (await catalog()).nodes.length===nodes.split(',').length} catch {return false}
    })
    const db = new DatabaseSync(`${dir}/center.sqlite`)
    return {dir,db,child,stop,stats,issue,catalog}
  } catch (error) {await stop();throw error}
}
