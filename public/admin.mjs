import { systems, architectures } from './platform.mjs'

const element = id => document.getElementById(id)
const main = document.querySelector('main')
const form = element('publish')
const token = element('token')
const notice = element('notice')
for (const [field,labels] of [['os',systems],['arch',architectures]]) {
  for (const [value,label] of Object.entries(labels)) form.elements[field].add(new Option(label,value))
}

async function api(path,body) {
  const response = await fetch(`/api/admin/${path}`,{
    method:body?'POST':'GET',cache:'no-store',
    headers:{Authorization:`Bearer ${token.value}`,'Content-Type':'application/json'},
    body:body && JSON.stringify(body)
  })
  const data = await response.json()
  if (!response.ok) throw Error(data.error)
  return data
}

function row(table,values) {
  const line = element(table).insertRow()
  for (const value of values) line.insertCell().textContent = value
  return line
}

const bytes = count => `${(count/1048576).toFixed(2)} MiB`

async function refresh(action,body) {
  notice.textContent = '正在更新…'
  const buttons = document.querySelectorAll('button')
  for (const button of buttons) button.disabled = true
  try {
    if (action) await api(action,body)
    const {nodes,totals,releases} = await api('status')
    element('nodes').replaceChildren()
    element('releases').replaceChildren()
    for (const {node,enabled,online,seen,files} of nodes) {
      const states = Object.fromEntries(totals.filter(item => item.node===node).map(item => [item.state,item]))
      const counts = ['pending','active','closed'].map(state => states[state]?.grants ?? 0).join(' / ')
      const line = row('nodes',[node,online?'在线':'离线',seen?new Date(seen).toLocaleString():'—',files,
        counts,bytes(states.closed?.used ?? 0),bytes(states.closed?.lost ?? 0)])
      const button = document.createElement('button')
      button.textContent = enabled?'停用':'启用'
      button.onclick = () => refresh('nodes',{node,enabled:!enabled})
      line.insertCell().append(button)
    }
    for (const item of releases) {
      row('releases',[item.product,item.os,item.arch,item.version,item.url.split('/').pop(),item.sha256 ?? '仅直链'])
    }
    main.hidden = false
    notice.textContent = `${action==='releases'?'登记成功 · ':''}${nodes.length} 个节点 · 更新于 ${new Date().toLocaleTimeString()}`
  } catch (error) {
    main.hidden = true
    notice.textContent = error.message
  } finally {
    for (const button of buttons) button.disabled = false
  }
}

element('login').onsubmit = event => {
  event.preventDefault()
  refresh()
}
element('logout').onclick = () => {
  token.value = ''
  location.reload()
}
form.onsubmit = event => {
  event.preventDefault()
  const body = Object.fromEntries(new FormData(form))
  if (!body.sha256) delete body.sha256
  refresh('releases',body)
}
