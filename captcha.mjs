import { check } from './ledger.mjs'

const providers = new Map([
  ['hcaptcha','https://api.hcaptcha.com/siteverify'],
  ['turnstile','https://challenges.cloudflare.com/turnstile/v0/siteverify']
])

export function captcha(env,request=fetch) {
  const keys = {}
  const verifying = new Map()
  for (const method of providers.keys()) {
    const prefix = method.toUpperCase()
    if (env[`${prefix}_SECRET`] && env[`${prefix}_SITEKEY`]) keys[method] = env[`${prefix}_SITEKEY`]
  }
  async function verify(method,token,ip,proof) {
    check(providers.has(method) && keys[method],400,'此验证码未配置')
    if (!verifying.has(proof)) {
      const body = new URLSearchParams({response:token,remoteip:ip,secret:env[`${method.toUpperCase()}_SECRET`]})
      if (method === 'hcaptcha') body.set('sitekey',keys[method])
      const task = request(providers.get(method),{method:'POST',body,signal:AbortSignal.timeout(8000)})
        .then(async response => {
          check(response.ok,503,'验证码服务暂时不可用')
          const result = await response.json()
          check(result.success === true && (!env.CAPTCHA_HOSTNAME || env.CAPTCHA_HOSTNAME === result.hostname),403,'验证码无效')
        }).finally(() => verifying.delete(proof))
      verifying.set(proof,task)
    }
    await verifying.get(proof)
  }
  return {keys,verify}
}
