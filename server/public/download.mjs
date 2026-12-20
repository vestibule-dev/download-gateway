import { architectures, detect, systems, selectRelease } from './platform.mjs'
import { preloadChallenges } from './challenges.mjs'

const element = id => document.getElementById(id)
const [os,arch,version,notice,github,mirror,node,provider,issue,result] =
  ['os','arch','version','notice','github','mirror','node','provider','issue','result'].map(element)
const query = new URLSearchParams(location.search)
let data, selection, challenges, busy=false, generation=0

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

function updateChallenge(state) {
  issue.disabled = busy || !selection || !challenges?.token(provider.value)
  const status = element('challenge-status')
  status.textContent = state.error || (state.loading ? '正在预加载验证服务…' :
    state.token ? '验证已完成，可以获取加速下载链接。' : '请完成人机验证，即可获取加速下载链接。')
  element('retry').hidden = !state.error
}

function changed() {
  generation++
  if (busy) for (const method of challenges.methods) challenges.reset(method)
  busy = false
  result.replaceChildren()
  issue.textContent = '验证并获取加速下载链接'
  challenges?.activate(provider.value)
}

function render() {
  selection = selectRelease(data.rows,{os:os.value,arch:arch.value,version:version.value})
  if (!version.value) selection = null
  const asset = element('asset')
  github.hidden = !selection
  github.removeAttribute('href')
  mirror.hidden = true
  element('unavailable').hidden = !selection
  asset.textContent = '请选定系统、架构和版本。'
  if (selection) {
    const name = new URL(selection.url).pathname.split('/').pop()
    try { asset.textContent = decodeURIComponent(name) } catch { asset.textContent = name }
    if (selection.sha256) {
      const checksum = document.createElement('small')
      checksum.textContent = `SHA-256 ${selection.sha256}`
      asset.append(checksum)
    }
    github.href = selection.url
    const nodes = data.mirror?.available[selection.sha256] ?? []
    if (nodes.length && provider.length) {
      const preferred = nodes.includes(node.value) ? node.value : ''
      options(node,['',...nodes],{'':'随机节点 · 自动分配',...data.mirror.nodeNames},preferred)
      mirror.hidden = false
      element('unavailable').hidden = true
      element('node-count').textContent = `${nodes.length} 个可用节点`
    }
  }
  changed()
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

async function start() {
  const response = await fetch(`/api/releases?${query}`)
  data = await response.json()
  if (!response.ok) throw Error(data.error)
  element('product').textContent = data.name
  document.title = `${data.name} · 下载中心`
  challenges = preloadChallenges(data.mirror?.keys ?? {},element('challenge'),updateChallenge)
  const providers = challenges.methods
  options(provider,providers,{turnstile:'Cloudflare Turnstile',hcaptcha:'hCaptcha'},providers[0])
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
    ? `已为你预选 ${systems[suggestedOS]} · ${architectures[suggestedArch]} · ${suggested.version}，也可手动更改。`
    : '请选择目标设备的系统、架构与版本。'
  options(os,data.rows.map(row => row.os),systems,suggestedOS)
  platforms(suggestedArch,data.version)
  element('selector').hidden = false
}

os.onchange = () => platforms()
arch.onchange = () => versions()
version.onchange = render
provider.onchange = node.onchange = changed
element('retry').onclick = () => challenges.reset(provider.value)
issue.onclick = async () => {
  const method = provider.value
  const token = challenges.token(method)
  if (busy || !token || !selection) return
  const current = generation
  const {product,os,arch,version} = selection
  busy = true
  issue.disabled = true
  issue.textContent = '正在获取加速链接…'
  result.textContent = '正在验证并分配下载节点，请稍候…'
  try {
    const response = await fetch(`/api/public/issue?${new URLSearchParams({product,os,arch,version})}`,{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({node:node.value,method,token})
    })
    const reply = await response.json()
    if (current!==generation) return
    if (!response.ok) throw Error(reply.error || '领取失败')
    const link = document.createElement('a')
    link.href = reply.url
    link.className = 'download-link'
    link.textContent = `立即下载 · ${reply.nodeName || data.mirror.nodeNames[reply.node] || '加速节点'}`
    const note = document.createElement('small')
    note.textContent = '链接已就绪，请点击下载。支持断点续传，请勿分享此链接。'
    result.replaceChildren(link,note)
    issue.textContent = '重新验证并获取链接'
  } catch (error) {
    if (current!==generation) return
    result.textContent = error.message
    issue.textContent = '验证并重新获取链接'
  } finally {
    if (current===generation) {
      busy = false
      challenges.reset(method)
    }
  }
}
start().catch(error => {notice.textContent=`无法获取版本：${error.message}`})
