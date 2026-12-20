import { architectures, detect, systems, selectRelease } from './platform.mjs'

const element = id => document.getElementById(id)
const [os,arch,version,notice,github,mirror,node,provider,issue,result] =
  ['os','arch','version','notice','github','mirror','node','provider','issue','result'].map(element)
const query = new URLSearchParams(location.search)

function options(field,values,labels,preferred) {
  const unique = [...new Set(values)]
  field.replaceChildren(...unique.map(value => new Option(labels[value] ?? value,value)))
  if (unique.includes(preferred)) field.value = preferred
  else if (unique.length>1 || preferred) {
    field.prepend(new Option('请选择',''))
    field.value = ''
  }
  field.disabled = !unique.length
}

const scripts = {turnstile:'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit',
  hcaptcha:'https://js.hcaptcha.com/1/api.js?render=explicit'}
let selection, widget, token, generation=0
async function challenge() {
  const current = ++generation
  widget?.remove()
  widget = token = null
  issue.disabled = true
  result.replaceChildren()
  if (mirror.hidden || !mirror.open) return
  const method = provider.value
  try {
    if (!window[method]) {
      await new Promise((resolve,reject) => {
        const script = document.createElement('script')
        script.src = scripts[method]
        script.onload = resolve
        script.onerror = reject
        document.head.append(script)
      })
    }
    if (current!==generation) return
    const api = window[method]
    const id = api.render(element('challenge'),{
      sitekey:data.mirror.keys[method],
      callback:value => { if (current===generation) {token=value;issue.disabled=false} },
      'expired-callback':() => { if (current===generation) {token=null;issue.disabled=true} }
    })
    widget = {remove:() => api.remove(id)}
  } catch {
    if (current===generation) result.textContent = '验证加载失败。请切换验证方式，或直接从 GitHub 下载。'
  }
}

function render() {
  selection = selectRelease(data.rows,{os:os.value,arch:arch.value,version:version.value})
  if (!version.value) selection = null
  const asset = element('asset')
  github.hidden = !selection
  github.removeAttribute('href')
  mirror.hidden = true
  asset.textContent = '请选定系统、架构和版本。'
  if (selection) {
    const name = new URL(selection.url).pathname.split('/').pop()
    try { asset.textContent = decodeURIComponent(name) } catch { asset.textContent = name }
    if (selection.sha256) {
      const checksum = document.createElement('small')
      checksum.textContent = `SHA-256: ${selection.sha256}`
      asset.append(checksum)
    }
    github.href = selection.url
    const nodes = data.mirror?.available[selection.sha256] ?? []
    if (nodes.length && provider.length) {
      options(node,nodes,{},nodes[0])
      mirror.hidden = false
    }
  }
  challenge()
}

function versions(preferred) {
  const matches = data.rows.filter(row => row.os===os.value && row.arch===arch.value)
  const labels = Object.fromEntries(matches.map(row => [row.version,`${row.version}${row.latest?' · 最新':''}`]))
  options(version,matches.map(row => row.version),labels,preferred || matches[0]?.version)
  render()
}

function platforms(preferred,release) {
  options(arch,data.rows.filter(row => row.os===os.value).map(row => row.arch),architectures,preferred)
  versions(release)
}

let data
async function start() {
  const response = await fetch(`/api/releases?${query}`)
  data = await response.json()
  if (!response.ok) throw Error(data.error)
  element('product').textContent = `${data.product} 下载中心`
  if (!data.rows.length) {notice.textContent='该产品暂未发布安装包。';return}
  let hints = {}
  try {
    hints = await navigator.userAgentData?.getHighEntropyValues(['architecture','bitness','wow64']) ?? {}
  } catch {}
  const device = detect({...hints,ua:navigator.userAgent,touch:navigator.maxTouchPoints})
  const suggestedOS = query.get('os') ?? device.os ?? data.os
  const suggestedArch = query.get('arch') ?? device.arch ?? data.arch
  const suggested = selectRelease(data.rows,{os:suggestedOS,arch:suggestedArch,version:data.version})
  notice.textContent = suggested
    ? `预选 ${systems[suggestedOS]} · ${architectures[suggestedArch]} · ${suggested.version}。请核对目标设备，所有选项均可更改。`
    : '未能准确匹配目标设备或指定版本，请手动选择。'
  const providers = Object.keys(data.mirror?.keys ?? {}).filter(key => Object.hasOwn(scripts,key))
  options(provider,providers,{turnstile:'Turnstile',hcaptcha:'hCaptcha'},providers[0])
  options(os,data.rows.map(row => row.os),systems,suggestedOS)
  platforms(suggestedArch,data.version)
  if (data.mainland && !mirror.hidden) mirror.open = true
  element('selector').hidden = false
}

os.onchange = () => platforms()
arch.onchange = () => versions()
version.onchange = render
mirror.ontoggle = provider.onchange = node.onchange = challenge
issue.onclick = async () => {
  if (!token || !selection) return
  const current = generation
  const {product,os,arch,version} = selection
  issue.disabled = true
  result.textContent = '正在验证…'
  try {
    const response = await fetch(`/api/public/issue?${new URLSearchParams({product,os,arch,version})}`,{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({node:node.value,method:provider.value,token})
    })
    const reply = await response.json()
    if (current!==generation) return
    if (!response.ok) throw Error(reply.error || '领取失败')
    const link = document.createElement('a')
    link.href = reply.url
    link.textContent = `从 ${reply.node} 下载 ${version}`
    result.replaceChildren(link)
  } catch (error) {
    if (current!==generation) return
    challenge()
    result.textContent = error.message
  }
}
start().catch(error => {notice.textContent=`无法获取版本：${error.message}`})
