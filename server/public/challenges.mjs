const sources = {
  turnstile:'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit',
  hcaptcha:'https://js.hcaptcha.com/1/api.js?render=explicit'
}
const loading = new Map()

function load(method) {
  if (loading.has(method)) return loading.get(method)
  if (window[method]?.render) return Promise.resolve(window[method])
  const task = new Promise((resolve,reject) => {
    const script = document.createElement('script')
    const callback = `gateway_${method}_ready`
    let timer
    const finish = error => {
      clearTimeout(timer)
      delete window[callback]
      script.onerror = null
      if (error) {
        script.remove()
        loading.delete(method)
        reject(error)
      } else resolve(window[method])
    }
    window[callback] = () => finish()
    script.src = `${sources[method]}&onload=${callback}`
    script.async = true
    script.onerror = () => finish(Error('验证码加载失败'))
    timer = setTimeout(() => finish(Error('验证码加载超时')),15000)
    document.head.append(script)
  })
  loading.set(method,task)
  return task
}

export function preloadChallenges(keys,container,onChange) {
  const states = new Map()
  let selected
  function notify(method) {
    if (selected===method && states.has(method)) onChange(states.get(method))
  }
  async function prepare(method) {
    const state = states.get(method)
    state.error = ''
    state.loading = true
    notify(method)
    try {
      const api = await load(method)
      state.api = api
      const invalidate = () => {
        state.token = null
        notify(method)
      }
      state.id = api.render(state.host,{
        sitekey:keys[method],
        callback:token => {
          state.token = token
          state.error = ''
          notify(method)
        },
        'expired-callback':invalidate,
        'timeout-callback':invalidate,
        'error-callback':() => {
          state.error = '验证服务暂不可用，请重试或切换验证方式。'
          invalidate()
        }
      })
    } catch {
      state.error = '验证加载失败，请重试或切换验证方式，也可从 GitHub 下载。'
    } finally {
      state.loading = false
      notify(method)
    }
  }
  for (const method of Object.keys(keys).filter(method => Object.hasOwn(sources,method))) {
    const host = document.createElement('div')
    host.hidden = true
    container.append(host)
    states.set(method,{host,token:null,error:'',loading:true})
  }
  for (const method of states.keys()) prepare(method)
  return {
    methods:[...states.keys()],
    activate(method) {
      selected = method
      for (const [name,state] of states) state.host.hidden = name!==method
      notify(method)
    },
    token(method) {
      return states.get(method)?.token
    },
    reset(method) {
      const state = states.get(method)
      if (!state) return
      state.token = null
      state.error = ''
      if (state.api && state.id!==undefined) {
        try { state.api.reset(state.id) }
        catch { state.error = '验证码重置失败，请刷新页面后重试。' }
      } else if (!state.loading) prepare(method)
      notify(method)
    }
  }
}
