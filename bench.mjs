import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { get } from 'node:http'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { availableParallelism } from 'node:os'
import { simulate, until } from './simulation.mjs'

const mib = 1048576
const round = number => Number(number.toFixed(2))
const count = 32
const size = 20*mib

async function monitor(center,node) {
  const script = `$ids=@(${center},${node}); while ($true) {
    $procs=@(Get-Process -Id $ids -ErrorAction SilentlyContinue | Sort-Object Id)
    if ($procs.Count -ne 2) {break}
    [Console]::WriteLine((@($procs | ForEach-Object { @($_.Id,$_.TotalProcessorTime.Ticks,$_.WorkingSet64) }) -join ','))
    Start-Sleep -Milliseconds 100
  }`
  const proc = spawn('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true})
  const lines = createInterface({input:proc.stdout})
  const samples = []
  lines.on('line',line => {
    const values = line.split(',').map(Number)
    const row = {time:performance.now()}
    for (const offset of [0,3]) row[values[offset]] = {cpu:values[offset+1]/10000,rss:values[offset+2]/mib}
    samples.push(row)
  })
  await once(lines,'line')
  return {
    stop:() => proc.kill(),
    async start() {
      await once(lines,'line')
      const start = samples.length-1
      return async () => {
        await once(lines,'line')
        const rows = samples.slice(start)
        const usage = pid => ({cpuCores:round((rows.at(-1)[pid].cpu-rows[0][pid].cpu)/(rows.at(-1).time-rows[0].time)),
          peakMiB:round(Math.max(...rows.map(row => row[pid].rss)))})
        return {center:usage(center),node:usage(node)}
      }
    }
  }
}

function download(url, range, abort=false, pace=0) {
  return new Promise((resolve,reject) => {
    const headers = range ? {Range:range} : {}
    let received = 0
    const started = performance.now()
    get(url,{headers},response => {
      if (![200,206,404,410,429].includes(response.statusCode)) reject(Error(`HTTP ${response.statusCode}`))
      response.on('data',data => {
        if (response.statusCode===200 || response.statusCode===206) received += data.length
        if (abort) response.destroy()
        if (pace) {
          const wait = started+received/pace*1000-performance.now()
          if (wait>1) {
            response.pause()
            setTimeout(() => response.resume(),wait)
          }
        }
      })
      response.on('error',error => {if (error.code!=='ECONNRESET') reject(error)})
      response.on('close',() => resolve(received))
    }).on('error',reject)
  })
}

async function run(interval,paced=false) {
  const sim = await simulate({interval,count:count+2,size,idle:4000,nodes:'east:18801'})
  let meter
  try {
    sim.db.prepare('UPDATE accounts SET balance=? WHERE name=?').run(10000*mib,'alice')
    meter = await monitor(sim.child.pid,(await sim.stats())[0].pid)
    const report = {interval,paced,cores:availableParallelism(),dir:sim.dir}
    const measure = await meter.start()
    const start = performance.now()
    const jobs = Array.from({length:count},(_,index) => index)
    const grants = await Promise.all(jobs.map(index => sim.issue(index)))
    assert.ok(grants.every(grant => grant.status===200),JSON.stringify(grants.filter(grant => grant.status!==200)))
    const issued = performance.now()
    const totals = await Promise.all(grants.map(grant => download(grant.url,null,false,paced?125000000/count:0)))
    const complete = performance.now()
    report.normal = {count,issueMs:round(issued-start),downloadMs:round(complete-issued),
      MiBps:round(count*size/mib*1000/(complete-issued)),...await measure()}
    assert.ok(totals.every(total => total===size))
    const capGrant = await sim.issue(count)
    const segmentStart = performance.now()
    let received = 0
    for (let batch=0;batch<20 && received<capGrant.cap;batch++) {
      const results = await Promise.all(jobs.map(index => download(capGrant.url,`bytes=${index*131072}-${(index+1)*131072-1}`)))
      received += results.reduce((sum,value) => sum+value,0)
    }
    assert.equal(received,capGrant.cap)
    const lookup = sim.db.prepare(`SELECT * FROM grants WHERE file=? AND state='closed'`)
    const exhausted = await until(() => lookup.get(`${count}.bin`))
    report.segments = {totalMs:round(performance.now()-segmentStart),received,used:exhausted.used,extra:exhausted.used-exhausted.cap}
    assert.equal(exhausted.used,capGrant.cap)
    const broken = await sim.issue(count+1)
    const reads = await Promise.all(jobs.map(() => download(broken.url,null,true)))
    const read = reads.reduce((sum,value) => sum+value,0)
    await until(() => sim.db.prepare(`SELECT count(*) AS total FROM grants WHERE state='closed'`).get().total===count+2,interval+15000)
    const interrupted = lookup.get(`${count+1}.bin`)
    report.aborted = {read,used:interrupted.used,aboveCap:Math.max(0,interrupted.used-broken.cap)}
    assert.ok(interrupted.used>=read && interrupted.used<=broken.cap)
    const rows = sim.db.prepare(`SELECT * FROM grants WHERE file NOT IN (?,?)`).all(`${count}.bin`,`${count+1}.bin`)
    assert.ok(rows.every(row => row.used===size && row.lost===0))
    const debited = 10000*mib-sim.db.prepare(`SELECT balance FROM accounts WHERE name='alice'`).get().balance
    assert.equal(debited,size*count+received+interrupted.used)
    const [metrics] = await sim.stats()
    report.records = {writes:metrics.commits,avgQueueAndCommitMs:round(metrics.queueMs/metrics.commits),
      maxQueueAndCommitMs:round(metrics.maxMs),maxReportMs:Math.max(...rows.map(row => row.settled-row.ended)),
      chargedBytes:debited,accountingError:debited-size*count-received-interrupted.used}
    console.log(JSON.stringify(report))
  } finally {
    meter?.stop()
    await sim.stop()
    sim.db.close()
    await delay(300)
  }
}

if (process.argv.includes('--paced')) await run(1000,true)
else for (const interval of [100,1000,5000]) await run(interval)
