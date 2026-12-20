import { systems,architectures } from './platform.mjs'

const find = selector => document.querySelector(selector)
const login = find('#login')
const dialog = find('dialog')
const editor = find('#editor')
const article = find('article')
const pages = {
  home:['仪表盘','分发概览与节点运行状态','M3 3h7v8H3z M14 3h7v5h-7z M3 15h7v6H3z M14 12h7v9h-7z'],
  nodes:['下载节点','管理下载服务器、同步清单和运行参数','M3 4h18v6H3z M3 14h18v6H3z M7 7h1 M7 17h1'],
  products:['产品管理','为每个产品指定公开 GitHub 仓库及分发节点','M12 2 3 7v10l9 5 9-5V7L12 2 M3 7l9 5 9-5 M12 12v10 M8 5l9 5'],
  releases:['版本管理','仅发布经确认的安装包，已登记的来源不可替换','M3 3h9l9 9-9 9-9-9z M8 8h.1'],
  policy:['下载策略','全局地域限制对所有下载节点生效','M12 2 4 5v6q0 7 8 11 8-4 8-11V5z M8 12l3 3 5-6'],
  captcha:['验证码配置','启用至少一种验证方式后才能签发节点链接','M6 10h12v11H6z M8 10V7a4 4 0 0 1 8 0v3 M12 14v3'],
  system:['系统设置','新建节点默认继承全局运行参数','M4 6h6m4 0h6M4 12h10m4 0h2M4 18h2m4 0h10 M10 4h4v4h-4z M14 10h4v4h-4z M6 16h4v4H6z'],
  logs:['操作日志','最近 300 条管理操作与异常记录','M5 3h14v18H5z M9 8h6 M9 12h6 M9 16h4']
}
const escape = value => String(value??'').replace(/[&<>"']/g,char => `&#${char.charCodeAt(0)};`)
const icon = path => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`
const button = (text,action,style='') => `<button type="button" class="${style}" data-action="${action}">${text}</button>`
const primary = (text,action) => button(text,action,'primary')
const tag = (text,style='neutral') => `<span class="tag ${style}">${escape(text)}</span>`
const date = time => time ? new Date(time).toLocaleString('zh-CN',{hour12:false}) : '未上报'
const empty = text => `<div class="empty">${text}</div>`
const panel = (title,html) => `<section class="panel">${title?`<h2>${title}</h2>`:''}${html}</section>`
const table = (columns,rows) => rows.length ? `<div class="scroll"><table>
  <thead><tr>${columns.map(title => `<th>${title}</th>`).join('')}</tr></thead>
  <tbody>${rows.map(cells => `<tr>${cells.map(cell => `<td>${cell}</td>`).join('')}</tr>`).join('')}</tbody>
  </table></div>` : empty('暂无记录')
const bytes = value => {
  const unit = Math.min(4,Math.floor(Math.log2(value || 1)/10))
  return `${(value/1024**unit).toFixed(unit?2:0)} ${['B','KiB','MiB','GiB','TiB'][unit]}`
}

let page = 'home', state, logs, timer, expires
const nav = find('nav')
nav.innerHTML = Object.entries(pages).map(([key,[title,,path]]) =>
  `${key==='home'?'<small>分发管理</small>':key==='policy'?'<small>配置与维护</small>':''}
   <button type="button" data-page="${key}">${icon(path)}${title}</button>`).join('')
for (const logo of document.querySelectorAll('.logo')) logo.innerHTML = icon('M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5')

function notice(text) {
  const status = find('#notice')
  if (dialog.open) {
    editor.querySelector('[role=alert]').textContent = text
    return
  }
  status.textContent = text
  status.hidden = false
  clearTimeout(timer)
  timer = setTimeout(() => status.hidden=true,4200)
}

function lock() {
  clearTimeout(expires)
  dialog.close()
  editor.replaceChildren()
  article.replaceChildren()
  state = logs = null
  page = 'home'
  find('#auth').hidden = false
  find('#shell').hidden = true
  login.reset()
  login.elements.token.focus()
}

async function api(path,method='GET',data) {
  const headers = {'Content-Type':'application/json'}
  if (method!=='GET' && path!=='session') headers['If-Match'] = String(state.revision)
  const response = await fetch('/api/admin/'+path,{method,headers,body:JSON.stringify(data)})
  const result = await response.json()
  if (!response.ok) {
    if (response.status===403 && path!=='session') lock()
    throw Error(result.error || '请求失败')
  }
  return result
}

const errors = {'invalid-config':'参数无效','country-db':'地域 IP 库无效或缺失',listen:'监听失败',sync:'安装包同步失败'}
const online = row => !row.enabled ? tag('已停用') : row.online ? tag('在线','good dot') : tag(row.bound?'离线':'未绑定','warn')
const applied = row => row.legacy ? tag('旧协议','warn') : row.error ? tag('应用失败','bad') :
  row.desired!==row.applied ? tag('待下发','warn') : row.restart ? tag('待重启生效','warn') : tag('已同步','good')
function nodeTable(simple=false) {
  if (!state.nodes.length) return empty('创建下载节点后，在此查看心跳和配置状态。')
  return table(['节点名称','状态','配置版本','安装包','最近心跳',...(simple?[]:['关联产品','操作'])],
    state.nodes.map((row,index) => {
      const assigned = state.releases.filter(item => item.enabled && item.sha256 && row.products.includes(item.product) &&
        state.products.some(product => product.product===item.product && product.enabled))
      return [
        `<b>${escape(row.name)}</b><small>${row.node} · ${escape(row.origin)}</small>`,
        online(row),`${applied(row)}<small>v${row.applied} / v${row.desired} ${errors[row.error]||''}</small>`,
        `${assigned.filter(item => row.assets.includes(item.sha256)).length} / ${assigned.length}`,
        date(row.seen),...(simple?[]:[`${row.products.join('、')||'—'}<small>待结算 ${row.pending} 笔</small>`,
          `<div class="actions">${button('编辑',`node:${index}`)}${button(row.enabled?'停用':'启用',`toggle:${index}`)}
          ${button('更多',`more:${index}`)}</div>`])
      ]
    }))
}

function dashboard() {
  const {nodes,products,settings,releases,totals,today} = state
  const abnormal = nodes.filter(row => row.enabled && (!row.online || row.error || row.restart))
  const steps = [['创建产品','product',products.length],['配置验证码','go:captcha',settings.turnstile || settings.hcaptcha],
    ['下载策略','go:policy',state.policyReviewed],['新增节点','node',nodes.length]]
  const guide = steps.every(step => step[2]) ? '' : `<section class="guide"><h2>初始化向导</h2>
    <p>依次完成分发设置，再到版本管理登记首个安装包。</p><div class="steps">
    ${steps.map(([title,action,done],index) => button(`<b>${done?'✓':index+1}</b>${title}`,action,`step ${done?'done':''}`)).join('')}</div></section>`
  const metrics = [
    ['在线节点',`${nodes.filter(row => row.online && row.enabled).length} / ${nodes.length}`,`${abnormal.length} 个异常节点`,pages.nodes[2]],
    ['安装包',releases.length,`${products.length} 个产品`,pages.products[2]],
    ['今日下载',today,'UTC · 已领取授权','M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5'],
    ['累计流量',bytes(totals.reduce((sum,row) => sum+row.used,0)),'已结算传输量','M2 12h5l3-8 4 16 3-8h5']
  ]
  return guide+`<div class="metrics">${metrics.map(([title,value,note,path]) =>
    `<div class="metric"><div>${title}${icon(path)}</div><strong>${value}</strong><small>${note}</small></div>`).join('')}</div>`+
    panel('节点概览',nodeTable(true))+`<div class="split">${panel('异常节点',abnormal.map(row =>
      `<div class="row">${escape(row.name)} ${tag(errors[row.error] || (!row.online?'未收到心跳':'待重启生效'),'warn')}</div>`).join('') || empty('暂无异常'))}
    ${panel('快捷操作',`<div class="pad actions">${primary('新增节点','node')}${button('创建产品','product')}${button('登记版本','release')}</div>`)}</div>`
}

const field = (label,key,value='',type='text',attrs='') =>
  `<label>${label}<input type="${type}" name="${key}" value="${escape(value)}" ${attrs}></label>`
const select = (label,key,options,value) => `<label>${label}<select name="${key}" required>${Object.entries(options)
  .map(([id,name]) => `<option value="${escape(id)}" ${id===value?'selected':''}>${escape(name)}</option>`).join('')}</select></label>`
const toggle = (label,key,checked) => `<label><input type="checkbox" name="${key}" ${checked?'checked':''}>${label}</label>`
const group = (title,key,rows,ids=[]) => `<fieldset><legend>${title}</legend>${rows.map(row =>
  `<label><input type="checkbox" name="${key}" value="${row[key]}" ${ids.includes(row[key])?'checked':''}>${escape(row.name)}</label>`).join('')||'<small>暂无可选项，可稍后关联。</small>'}</fieldset>`
const save = (text='保存并下发') => `<footer><button class="primary">${text}</button></footer>`
const runtimeFields = {listen:'监听地址',proxy:'信任反向代理 · CIDR',concurrency:'单 IP 最大并发',heartbeat:'心跳间隔（秒）',sync:'同步间隔（秒）',record:'记录间隔（秒）'}
const policyFields = {minute:'每分钟签发上限',hour:'每小时签发上限',day:'每日签发上限',ttl:'授权空闲有效期（秒）'}
const regions = value => value===null?'*':value?.join(',') ?? ''
function parameters(values,fields,inherited=false) {
  return Object.entries(fields).map(([key,label]) =>
    field(label,key,values[key],['listen','proxy'].includes(key)?'text':'number',
      inherited?`placeholder="继承：${escape(state.settings[key] || '不信任代理')}"`:
        key==='proxy'?'placeholder="留空不信任代理"':'required')).join('')
}

function settingsForm() {
  const values = state.settings
  let html
  if (page==='policy') {
    html = toggle('启用 IP 签发限流','ipLimit',values.ipLimit)+toggle('海外自动跳转 GitHub','redirect',values.redirect)+
      parameters(values,policyFields)+parameters(values,{concurrency:runtimeFields.concurrency})+
      field('全局允许地区 · 逗号分隔，* 表示不限','regions',regions(values.regions),'text','required')+
      '<p>地区使用两位国家或地区代码，如 CN,JP。节点只能缩小范围。每个授权最多下载文件大小的 3 倍。</p>'
  } else if (page==='captcha') {
    html = select('验证码优先级','captchaPriority',{
      turnstile:'Turnstile 优先（默认）',hcaptcha:'hCaptcha 优先'
    },values.captchaPriority[0])+field('验证域名（不含协议或端口）','hostname',values.hostname)+
      ['turnstile','hcaptcha'].map(method => `<h3>${method==='turnstile'?'Turnstile':'hCaptcha'}</h3>`+
        field('Site Key',method,values[method])+field('Secret Key',method+'Secret','','password',
          `autocomplete="new-password" placeholder="${state[method+'Set']?'已设置，留空保持不变':'尚未设置'}"`)).join('')+
      '<p>下载页默认使用优先级最高的已启用服务，并预加载所有已启用的验证码。密钥仅允许覆盖。清空 Site Key 可暂停对应服务；验证域名为空时不校验返回的主机名。</p>'
  } else {
    html = `<p>Worker 与 D1 已连接 · 配置版本 v${state.revision} · ${state.nodes.filter(row => row.online).length} 个节点有心跳</p>`+
      parameters(values,{timeout:'节点离线超时（秒）',...runtimeFields})+
      '<p>监听地址更改需手动重启节点。心跳间隔应小于超时时间的一半。节点单独设置优先于这里的默认值。</p>'
  }
  return panel(pages[page][0],`<form class="pad grid" id="settings">${html}${save()}</form>`)
}

function render() {
  const [title,note] = pages[page]
  const add = {nodes:['新增节点','node'],products:['创建产品','product'],releases:['登记版本','release']}[page]
  const content = {
    home:dashboard,nodes:() => panel('',nodeTable()),
    products:() => panel('',table(['产品','公开仓库','关联节点','状态','操作'],state.products.map((row,index) => [
      `<b>${escape(row.name)}</b> ${row.is_default?tag('默认','good'):''}<small>${row.product}</small>`,escape(row.repository),
      row.nodes.join('、')||'—',row.enabled?tag('已启用','good'):tag('已停用'),
      button('编辑','product:'+index)+' '+button('读取 GitHub','github:'+index)
    ]))),
    releases:() => panel('',table(['产品 / 版本','平台','安装包来源','同步进度','状态','操作'],state.releases.map((row,index) => {
      const nodes = state.nodes.filter(item => item.products.includes(row.product))
      return [`${escape(row.product)} · ${escape(row.version)}`,`${escape(row.os)} / ${escape(row.arch)}`,
        `<a href="${escape(row.url)}" target="_blank" rel="noreferrer">${escape(row.url.split('/').pop())}</a><small title="${escape(row.sha256)}">${row.sha256?'SHA-256 · '+escape(row.sha256.slice(0,16))+'…':'仅 GitHub 直链'}</small>`,
        row.sha256?`${nodes.filter(item => item.assets.includes(row.sha256)).length} / ${nodes.length} 节点`:'—',
        row.enabled?tag('已上架','good'):tag('已下架'),button(row.enabled?'下架':'上架',`publish:${index}`)+' '+button('详情',`detail:${index}`)]
    }))),
    logs:() => panel('',table(['时间','操作','对象','配置版本'],logs.map(row => [
      date(row.created),escape(row.action),escape(row.target),row.revision?'v'+row.revision:'—'
    ])))
  }
  find('#revision').textContent = '配置 v'+state.revision
  find('#health').textContent = '中心服务在线'
  for (const tab of nav.children) tab.classList.toggle('active',tab.dataset.page===page)
  article.innerHTML = `<div class="heading"><div><h1>${title}</h1><p>${note}</p></div>${add?primary('＋ '+add[0],add[1]):''}</div>${(content[page]||settingsForm)()}`
  if (find('#settings')) find('#settings').onsubmit = submit(saveSettings)
}

async function refresh(target=page) {
  const data = await api('status')
  if (target==='logs') logs = (await api('logs')).logs
  state = data
  page = target
  render()
}

function submit(action) {
  return async event => {
    event.preventDefault()
    const button = event.submitter
    if (button) button.disabled = true
    try { await action(new FormData(event.target)) }
    catch (error) { notice(error.message) }
    finally { if (button) button.disabled = false }
  }
}

function modal(title,html,action,text) {
  editor.innerHTML = `<div class="heading"><h2>${title}</h2>${button('关闭','close')}</div>
    <div class="grid">${html}<small role="alert" class="full"></small>${action?save(text):''}</div>`
  editor.onsubmit = submit(action || (() => {}))
  if (!dialog.open) dialog.showModal()
  dialog.scrollTop = 0
}
dialog.onclose = () => {
  editor.replaceChildren()
  editor.onsubmit = null
}

async function change(path,method,body,target=page) {
  const result = await api(path,method,body)
  if (result.secret) {
    modal('保存节点配置',`<p>节点 ${result.node} · 密钥仅显示一次。请将这两行保存到服务器工作目录的 .env，然后启动或重启程序。部分浏览器会省略文件名前的点，请核对并重命名为 .env。</p>
      <textarea class="full" readonly rows="5" id="credentials">${escape(`CENTER_URL=${location.origin}\nNODE_REGISTER_TOKEN=${result.secret}\n`)}</textarea>
      <div class="actions full">${primary('复制配置','copy')}${button('下载 .env','env')}</div>`)
  } else {
    dialog.close()
    notice('已保存 · 配置 v'+result.revision)
  }
  await refresh(target)
}

const parseRegions = value => value.trim()==='*'?null:value.toUpperCase().split(/[,，\s]+/).filter(Boolean)
function valuesOf(form,inherit=false) {
  const result = {}
  for (const [key,value] of form) {
    if (inherit && !value.trim()) continue
    if (key==='regions') result[key]=parseRegions(value)
    else if (key==='captchaPriority') result[key]=[value,...['turnstile','hcaptcha'].filter(method => method!==value)]
    else if (['proxy','listen','turnstile','hcaptcha','hostname'].includes(key)) result[key]=value.trim()
    else if (key in runtimeFields || key in policyFields || key==='timeout') result[key]=Number(value)
  }
  return result
}
async function saveSettings(form) {
  const settings = valuesOf(form)
  if (page==='policy') Object.assign(settings,{ipLimit:form.has('ipLimit'),redirect:form.has('redirect')})
  const body = {settings}
  if (page==='captcha') Object.assign(body,{turnstileSecret:form.get('turnstileSecret'),hcaptchaSecret:form.get('hcaptchaSecret')})
  await change('settings','PATCH',body,!state.nodes.length?'home':page)
}

function editNode(row) {
  const overrides = row?.overrides || {}
  modal(row?'编辑节点':'新增节点',
    field('节点名称','name',row?.name,'text','required placeholder="日本东京 01"')+
    field('节点编号','node',row?.node,'text',row?'readonly':'placeholder="留空自动生成"')+
    field('下载域名','origin',row?.origin,'url','required placeholder="https://jp01.example.com"')+
    field('允许地区 · 只能收紧全局限制','regions',regions(overrides.regions),'text','placeholder="留空继承，如 CN,JP"')+
    group('关联产品','product',state.products,row?.products)+
    '<h3>运行参数</h3><p>留空继承系统设置。更改监听地址需手动重启节点。</p>'+
    parameters(overrides,runtimeFields,true)+toggle('不信任反向代理','direct',overrides.proxy==='')+
    toggle('启用节点','enabled',row?row.enabled:true),form => {
      const overrides = valuesOf(form,true)
      if (form.has('direct')) overrides.proxy=''
      return change(row?'nodes/'+row.node:'nodes',row?'PATCH':'POST',{
        name:form.get('name').trim(),node:form.get('node').trim(),origin:form.get('origin').trim().replace(/\/$/,''),
        enabled:form.has('enabled'),products:form.getAll('product'),overrides
      },page)
    })
}

function editProduct(row) {
  modal(row?'编辑产品':'创建产品',
    field('产品名称','name',row?.name,'text','required')+field('产品标识','product',row?.product,'text',row?'readonly':'required placeholder="client"')+
    field('公开 GitHub 仓库','repository',row?.repository,'text','required placeholder="owner/repository"')+
    group('关联下载节点','node',state.nodes,row?.nodes)+toggle('启用产品','enabled',row?row.enabled:true)+
    toggle('设为默认产品','is_default',row?row.is_default:!state.products.length),
    form => change(row?'products/'+row.product:'products',row?'PUT':'POST',{
      product:form.get('product').trim(),name:form.get('name').trim(),repository:form.get('repository').trim(),
      nodes:form.getAll('node'),enabled:form.has('enabled'),is_default:form.has('is_default')
    }))
}

function editRelease(row={},assets=[]) {
  if (!state.products.length) return notice('请先创建产品')
  const choices = Object.fromEntries(state.products.map(item => [item.product,item.name]))
  modal(assets.length?'确认导入 GitHub 资产':'登记版本',
    (assets.length?`<div class="full">${select('选择资产','asset',Object.fromEntries(assets.map((item,index) => [index,item.tag+' · '+item.name])))}</div>`:'')+
    select('产品','product',choices,row.product)+field('稳定版本','version',row.version,'text','required placeholder="1.0.0"')+
    select('系统','os',systems,row.os)+select('架构','arch',architectures,row.arch)+
    `<div class="full">${field('GitHub Release 资产地址','url',row.url,'url','required')}</div>
    <div class="full">${field('SHA-256 · 无摘要仅提供 GitHub 直链','sha256',row.sha256,'text',assets.length?'required':'')}</div>
    <p>请核对平台、架构、版本及文件摘要。确认后立即上架。</p>`,form => {
      const data = Object.fromEntries(form)
      delete data.asset
      if (!data.sha256) delete data.sha256
      return change('releases','POST',data,'releases')
    },'确认登记并上架')
  if (assets.length) {
    const fields = editor.elements
    fields.asset.onchange = () => {
      const item = assets[fields.asset.value]
      fields.url.value = item.url
      fields.version.value = item.tag.replace(/^v/,'')
      fields.sha256.value = item.sha256
    }
    fields.asset.onchange()
  }
}

async function act(action) {
  const [key,index] = action.split(':')
  const node = state.nodes[index], product = state.products[index], release = state.releases[index]
  if (key==='go') return refresh(index)
  if (key==='close') return dialog.close()
  if (key==='copy') {
    await navigator.clipboard.writeText(find('#credentials').value)
    return notice('配置已复制，请妥善保管')
  }
  if (key==='env') {
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([find('#credentials').value],{type:'application/octet-stream'}))
    link.download = '.env'
    link.click()
    return setTimeout(() => URL.revokeObjectURL(link.href),1000)
  }
  if (key==='node') return editNode(node)
  if (key==='product') return editProduct(product)
  if (key==='release') return editRelease()
  if (key==='detail') return modal('安装包详情',`<textarea readonly class="full" rows="7">${escape(release.url)}\n${escape(release.sha256 || '未登记摘要')}</textarea>
    ${release.sha256?'':button('补充摘要','digest:'+index)}`)
  if (key==='digest') return editRelease(release)
  if (key==='github') {
    const result = await api(`products/${product.product}/github-releases`)
    const assets = result.releases.flatMap(item => item.assets.map(asset => ({...asset,tag:item.tag})))
    if (!assets.length) return notice('该公开仓库没有可导入的资产')
    return editRelease(product,assets)
  }
  if (key==='publish') {
    if (confirm(`确认${release.enabled?'下架':'上架'} ${release.product} ${release.version}？`)) {
      return change('releases','PATCH',{...release,enabled:!release.enabled})
    }
    return
  }
  const path = 'nodes/'+node.node
  if (key==='toggle') return change(path,'PATCH',{enabled:!node.enabled})
  if (key==='more') return modal(escape(node.name),`<p>实例：${node.bound?'已绑定':'未绑定'} · 待结算 ${node.pending} 笔。重新绑定或删除前必须停用并等待所有授权结算。</p>
    <div class="actions full">${button('重置密钥','rotate-secret:'+index)}${button('重新绑定','rebind:'+index)}${button('删除节点','delete:'+index,'danger')}</div>`)
  if (key==='delete') {
    if (confirm('确认软删除此节点并永久吊销密钥？历史统计将保留。')) return change(path,'DELETE')
    return
  }
  if (confirm(`${key==='rebind'?'将解除实例绑定并重置密钥。':''}旧密钥立即失效，请更新服务器 .env 并重启。继续？`)) {
    return change(`${path}/${key}`,'POST',{})
  }
}

document.addEventListener('click',async event => {
  const target = event.target.closest('button')
  if (!target?.dataset.action && !target?.dataset.page) return
  target.disabled = true
  find('aside').classList.remove('open')
  try { await act(target.dataset.action || 'go:'+target.dataset.page) }
  catch (error) { notice(error.message) }
  finally { target.disabled = false }
})
find('#menu').onclick = () => find('aside').classList.toggle('open')
find('#refresh').onclick = () => refresh().catch(error => notice(error.message))
find('#logout').onclick = async () => {
  try { await api('session','DELETE');lock() } catch (error) {notice(error.message)}
}
async function start() {
  const session = await api('session')
  await refresh()
  clearTimeout(expires)
  expires = setTimeout(lock,Math.max(0,session.expires-Date.now()))
  find('#auth').hidden = true
  find('#shell').hidden = false
}
login.onsubmit = submit(async form => {
  login.reset()
  try {
    await api('session','POST',{token:form.get('token')})
    await start()
  } catch (error) {login.querySelector('small').textContent = error.message}
})
start().catch(lock)
