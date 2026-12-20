import { check } from './check.mjs'

const providers = new Map([
  ['turnstile','https://challenges.cloudflare.com/turnstile/v0/siteverify'],
  ['hcaptcha','https://api.hcaptcha.com/siteverify']
])

export function captcha(settings,secrets,request=fetch) {
  const keys = {}
  const verifying = new Map()
  for (const method of settings.captchaPriority ?? providers.keys()) {
    if (secrets[method] && settings[method]) keys[method] = settings[method]
  }
  async function verify(method,token,ip,proof) {
    check(providers.has(method) && keys[method],400,'此验证码未配置')
    if (!verifying.has(proof)) {
      const body = new URLSearchParams({response:token,remoteip:ip,secret:secrets[method]})
      if (method === 'hcaptcha') body.set('sitekey',keys[method])
      const task = request(providers.get(method),{method:'POST',body,signal:AbortSignal.timeout(8000)})
        .then(async response => {
          check(response.ok,503,'验证码服务暂时不可用')
          const result = await response.json()
          check(result.success === true && (!settings.hostname || settings.hostname === result.hostname),403,'验证码无效')
        }).finally(() => verifying.delete(proof))
      verifying.set(proof,task)
    }
    await verifying.get(proof)
  }
  return {keys,verify}
}
