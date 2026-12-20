import { check } from './check.mjs'

const encoder = new TextEncoder()
const hex = bytes => Array.from(new Uint8Array(bytes),byte => byte.toString(16).padStart(2,'0')).join('')
export const randomKey = () => hex(crypto.getRandomValues(new Uint8Array(32)))
export const hash = async value => hex(await crypto.subtle.digest('SHA-256',encoder.encode(value)))
const encode = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)))
const decode = text => Uint8Array.from(atob(text),char => char.charCodeAt(0))

async function derive(token,salt) {
  check(Boolean(token),503,'未配置管理员密钥')
  const material = await crypto.subtle.importKey('raw',encoder.encode(token),'HKDF',false,['deriveKey'])
  return crypto.subtle.deriveKey({name:'HKDF',hash:'SHA-256',salt,info:encoder.encode('gateway/captcha/v1')},
    material,{name:'AES-GCM',length:256},false,['encrypt','decrypt'])
}

export async function seal(token,values) {
  const salt = crypto.getRandomValues(new Uint8Array(32))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await derive(token,salt)
  const data = await crypto.subtle.encrypt({name:'AES-GCM',iv},key,encoder.encode(JSON.stringify(values)))
  return JSON.stringify({salt:encode(salt),iv:encode(iv),data:encode(data)})
}

export async function unseal(token,secrets) {
  if (secrets==='{}') return {}
  const {salt,iv,data} = JSON.parse(secrets)
  const key = await derive(token,decode(salt))
  const bytes = await crypto.subtle.decrypt({name:'AES-GCM',iv:decode(iv)},key,decode(data))
  return JSON.parse(new TextDecoder().decode(bytes))
}

export const defaults = {
  listen:'127.0.0.1:8801',proxy:'127.0.0.1/32',concurrency:8,heartbeat:30,sync:60,record:1,
  regions:['CN'],timeout:90,redirect:true,ipLimit:true,minute:5,hour:20,day:50,ttl:900,
  hostname:'',turnstile:'',hcaptcha:'',captchaPriority:['turnstile','hcaptcha']
}
export const nodeKeys = ['listen','proxy','concurrency','heartbeat','sync','record','regions']
export const nodeName = /^[a-z][a-z0-9_-]{0,63}$/
export const productName = /^[a-z0-9][a-z0-9_-]{0,63}$/
export const repositoryName = /^[a-z0-9_-][\w.-]{0,99}\/(?!\.{1,2}$)[\w.-]{1,100}$/i
export const isObject = value => value && typeof value==='object' && !Array.isArray(value)
export const matches = (value,pattern) => typeof value==='string' && pattern.test(value)
export const validOrigin = value => typeof value==='string' && value.length<=255 && URL.canParse(value) &&
  new URL(value).protocol==='https:' && new URL(value).origin===value

function ipBits(address) {
  if (!address || !/^[\da-f:.]+$/i.test(address)) return 0
  if (address.includes(':')) return URL.canParse(`http://[${address}]/`) ? 128 : 0
  return address.split('.').length===4 && address.split('.').every(octet => /^(0|[1-9]\d{0,2})$/.test(octet) && +octet<=255) ? 32 : 0
}

export function validate(values,node=false) {
  check(isObject(values),400,'配置应为对象')
  const ranges = {heartbeat:[2,3600],sync:[5,86400],record:[1,60],timeout:[5,86400],
    concurrency:[1,1024],ttl:[30,86400],minute:[1,10000],hour:[1,10000],day:[1,10000]}
  for (const [key,value] of Object.entries(values)) {
    check(node ? nodeKeys.includes(key) : Object.hasOwn(defaults,key),400,'未知配置项')
    let ok
    if (Object.hasOwn(ranges,key)) {
      const [min,max] = ranges[key]
      ok = Number.isInteger(value) && value>=min && value<=max
    } else if (key==='captchaPriority') {
      ok = Array.isArray(value) && value.length===2 && new Set(value).size===2 &&
        value.every(method => ['turnstile','hcaptcha'].includes(method))
    } else if (key==='regions') {
      ok = value===null || (Array.isArray(value) && value.length<=250 && value.every(code => matches(code,/^[A-Z]{2}$/)))
    } else if (key==='listen') {
      const parts = typeof value==='string' && value.match(/^(?:\[([a-f\d:.]+)\]|([\d.]+)):([1-9]\d{0,4})$/i)
      ok = parts && ipBits(parts[1] || parts[2])===(parts[1]?128:32) && +parts[3]<=65535
    } else if (key==='proxy') {
      const parts = typeof value==='string' && value.match(/^(.+)\/([1-9]\d{0,2})$/)
      ok = value==='' || (parts && +parts[2]<=ipBits(parts[1]))
    } else if (key==='hostname') {
      ok = value==='' || matches(value,/^[a-z0-9][a-z0-9.-]{0,251}[a-z0-9]$/i)
    } else if (key==='turnstile' || key==='hcaptcha') {
      ok = matches(value,/^[\w.-]{0,256}$/)
    } else ok = typeof value==='boolean'
    check(ok,400,`无效配置：${key}`)
  }
  return values
}

export function effective(settings,overrides) {
  const merged = {...settings,...overrides}
  if (settings.regions && merged.regions) merged.regions = merged.regions.filter(code => settings.regions.includes(code))
  else if (settings.regions) merged.regions = settings.regions
  check(merged.heartbeat<settings.timeout,400,'心跳间隔必须小于节点超时')
  return Object.fromEntries(nodeKeys.map(key => [key,merged[key]]))
}

export const allows = (regions,country) => regions===null || regions.includes(country)

export async function readConfig(db) {
  const row = await db.prepare('SELECT * FROM gateway_config WHERE id=1').first()
  const stored = JSON.parse(row.settings)
  return {...row,stored,settings:validate({...defaults,...stored})}
}

export function audit(db,action,target,revision=null) {
  return db.prepare('INSERT INTO operations(created,action,target,revision) VALUES(?,?,?,?)')
    .bind(Date.now(),action,target,revision)
}
