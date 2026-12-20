import test from 'node:test'
import assert from 'node:assert/strict'

async function setup(context) {
  const previous = {window:globalThis.window,document:globalThis.document}
  context.after(() => {
    if (previous.window===undefined) delete globalThis.window
    else globalThis.window = previous.window
    if (previous.document===undefined) delete globalThis.document
    else globalThis.document = previous.document
  })
  const createElement = () => ({
    children:[],hidden:false,
    append(child) { this.children.push(child) },
    remove() { this.removed = true }
  })
  const head = createElement()
  globalThis.window = {}
  globalThis.document = {head,createElement}
  const { preloadChallenges } = await import(`../public/challenges.mjs?test=${encodeURIComponent(context.name)}`)
  const container = createElement()
  const updates = []
  const controller = preloadChallenges({turnstile:'turnstile-key',hcaptcha:'hcaptcha-key'},container,
    state => updates.push({...state}))
  const rendered = {}
  const resets = []
  const ready = async method => {
    window[method] = {
      render(host,options) {
        rendered[method] = {host,options}
        return `${method}-widget`
      },
      reset(id) { resets.push(id) }
    }
    window[`gateway_${method}_ready`]()
    await Promise.resolve()
  }
  return {head,container,controller,updates,rendered,resets,ready}
}

test('preloads both scripts and widgets, preserving independent tokens when switching',async context => {
  const {head,container,controller,updates,rendered,resets,ready} = await setup(context)
  assert.equal(head.children.length,2)
  assert.equal(container.children.length,2)
  assert.deepEqual(controller.methods,['turnstile','hcaptcha'])
  controller.activate('turnstile')
  assert.equal(updates.at(-1).loading,true)
  await ready('hcaptcha')
  await ready('turnstile')
  assert.equal(rendered.hcaptcha.options.sitekey,'hcaptcha-key')
  rendered.turnstile.options.callback('first-token')
  assert.equal(controller.token('turnstile'),'first-token')
  controller.activate('hcaptcha')
  assert.equal(rendered.turnstile.host.hidden,true)
  assert.equal(rendered.hcaptcha.host.hidden,false)
  rendered.hcaptcha.options.callback('second-token')
  controller.activate('turnstile')
  assert.equal(updates.at(-1).token,'first-token')
  assert.equal(controller.token('hcaptcha'),'second-token')
  assert.equal(head.children.length,2)
  assert.deepEqual(resets,[])
  rendered.turnstile.options['expired-callback']()
  assert.equal(controller.token('turnstile'),null)
  assert.equal(controller.token('hcaptcha'),'second-token')
  controller.reset('hcaptcha')
  assert.deepEqual(resets,['hcaptcha-widget'])
  assert.equal(controller.token('hcaptcha'),null)
  rendered.turnstile.options.callback('third-token')
  rendered.turnstile.options['error-callback']()
  assert.equal(controller.token('turnstile'),null)
  assert.match(updates.at(-1).error,/暂不可用/)
})

test('script failure is isolated and can be retried without reloading the other provider',async context => {
  const {head,controller,updates,rendered,ready} = await setup(context)
  controller.activate('turnstile')
  head.children[0].onerror()
  await Promise.resolve()
  await ready('hcaptcha')
  assert.match(updates.at(-1).error,/加载失败/)
  controller.activate('hcaptcha')
  rendered.hcaptcha.options.callback('working-token')
  controller.reset('turnstile')
  assert.equal(head.children.length,3)
  assert.equal(head.children[0].removed,true)
  await ready('turnstile')
  controller.activate('turnstile')
  assert.equal(updates.at(-1).error,'')
  assert.equal(controller.token('hcaptcha'),'working-token')
})

test('script timeout clears loading state and allows retry',async context => {
  context.mock.timers.enable({apis:['setTimeout']})
  const {head,controller,updates,ready} = await setup(context)
  controller.activate('hcaptcha')
  context.mock.timers.tick(15000)
  await Promise.resolve()
  assert.equal(updates.at(-1).loading,false)
  assert.match(updates.at(-1).error,/加载失败/)
  controller.reset('hcaptcha')
  await ready('hcaptcha')
  assert.equal(head.children.length,3)
  assert.equal(updates.at(-1).error,'')
})

test('no configured providers can be activated safely',async context => {
  const { preloadChallenges } = await import('../public/challenges.mjs')
  const controller = preloadChallenges({},null,() => assert.fail('unexpected callback'))
  assert.deepEqual(controller.methods,[])
  controller.activate('')
  controller.reset('')
  assert.equal(controller.token(''),undefined)
})
