import { captcha } from './captcha.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'

test('missing keys disable verification',async () => {
  const service = captcha({TURNSTILE_SITEKEY:'public'})
  assert.deepEqual(service.keys,{})
  await assert.rejects(service.verify('turnstile','token'),{status:400})
})

for (const method of ['hcaptcha','turnstile']) {
  test(`${method} siteverify: form, concurrent retry, errors and hostname`,async () => {
    const prefix = method.toUpperCase()
    const env = {CAPTCHA_HOSTNAME:'test.local',[prefix+'_SITEKEY']:'public',[prefix+'_SECRET']:'private'}
    let response = {success:true,hostname:'test.local'}
    let calls = 0
    const service = captcha(env,async (url,options) => {
      calls++
      assert.equal(url,method==='hcaptcha'?'https://api.hcaptcha.com/siteverify':'https://challenges.cloudflare.com/turnstile/v0/siteverify')
      assert.equal(options.method,'POST')
      assert.equal(options.body.get('remoteip'),'127.0.0.1')
      assert.equal(options.body.get('secret'),'private')
      assert.equal(options.body.get('response'),'test-token')
      if (method==='hcaptcha') assert.equal(options.body.get('sitekey'),'public')
      return Response.json(response)
    })
    assert.deepEqual(service.keys,{[method]:'public'})
    const attempt = () => service.verify(method,'test-token','127.0.0.1','proof')
    await Promise.all([attempt(),attempt()])
    assert.equal(calls,1)
    response = {success:false,hostname:'test.local'}
    await assert.rejects(attempt(),{status:403})
    response = {success:true,hostname:'wrong.local'}
    await assert.rejects(attempt(),{status:403})
  })
}
