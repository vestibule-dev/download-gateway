import test from 'node:test'
import assert from 'node:assert/strict'
import { Ledger } from './ledger.mjs'

const request = {node:'east',file:'app',version:'1',ip:'127.0.0.1',size:10485760,method:'account',account:'bob'}
const closed = grant => ({id:grant.id,event:`east:${grant.id}`,used:7340032,lost:0,ended:10000,reason:'idle'})

test('rolling windows share IP across nodes and verification methods', () => {
  const ledger = new Ledger(':memory:')
  for (let index=0;index<50;index++) {
    const time = Math.floor(index/20)*3600000 + Math.floor(index%20/5)*60000
    const args = {...request,account:null,method:'turnstile',proof:`token${index}`,node:index%2?'east':'west'}
    const grant = ledger.issue(args,time)
    assert.equal(ledger.issue(args,time).id,grant.id)
    if ([4,19,49].includes(index)) {
      const retry = {4:60,19:3420,49:79140}[index]
      assert.throws(() => ledger.issue(request,time),{status:429,retry})
    }
  }
  assert.ok(ledger.issue(request,86400000))
})

test('one overdraft; retry, wrong node, conflicting receipt and CAPTCHA fallback', () => {
  const ledger = new Ledger(':memory:')
  const grant = ledger.issue(request)
  assert.equal(ledger.issue({...request,node:'west'}).node,'east')
  const extra = {...request,node:'west',file:'b'}
  assert.throws(() => ledger.issue(extra),{status:402})
  const receipt = closed(grant)
  assert.throws(() => ledger.settle('west',receipt),{status:403})
  ledger.settle('east',receipt)
  ledger.settle('east',receipt)
  assert.throws(() => ledger.settle('east',{...receipt,used:1}),{status:409})
  assert.equal(ledger.db.prepare(`SELECT available FROM balances WHERE name='bob'`).get().available,-2097152)
  assert.throws(() => ledger.issue(extra),{status:402})
  const human = {...request,method:'hcaptcha',account:null,proof:'test'}
  ledger.issue(human)
  assert.throws(() => ledger.issue({...human,file:'b'}),{status:409})
})
