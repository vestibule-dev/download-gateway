import { readFileSync, writeFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { check } from '../src/check.mjs'
import { defaults, effective, hash, isObject, matches, nodeName, productName, repositoryName,
  seal, unseal, validate, validOrigin } from '../src/config.mjs'

function quote(value) {
  check(typeof value==='string' && !value.includes('\0'),400,'非法字符串')
  return `'${value.replaceAll("'","''")}'`
}

function object(value) {
  const parsed = typeof value==='string'?JSON.parse(value || '{}'):value ?? {}
  check(isObject(parsed),400,'预期 JSON 对象')
  return parsed
}

function guard(revision) {
  check(Number.isSafeInteger(revision) && revision>=1,400,'版本号无效')
  return `UPDATE gateway_config SET revision=CASE WHEN revision=${revision} THEN revision+1 ELSE 0 END WHERE id=1;`
}

export async function importSQL(input,overrides={}) {
  const origins = object(input.NODE_ORIGINS)
  const tokens = object(input.NODE_TOKENS)
  const regions = object(input.NODE_REGIONS)
  const repo = input.GITHUB_REPOSITORY
  const product = input.DEFAULT_PRODUCT || 'client'
  check(matches(repo,repositoryName) && matches(product,productName),400,'缺少有效的仓库或默认产品')
  check(Object.keys(tokens).every(node => Object.hasOwn(origins,node)),400,'存在没有域名的节点密钥')
  const flag = key => {
    check(input[key]==null || ['true','false'].includes(String(input[key])),400,`无效开关 ${key}`)
    return String(input[key])!=='false'
  }
  const settings = validate({...defaults,
    regions:flag('NODE_CN_ONLY')?['CN']:null,redirect:flag('OVERSEAS_REDIRECT'),ipLimit:flag('IP_LIMIT'),
    timeout:Number(input.NODE_TIMEOUT_SECONDS ?? 90),hostname:input.CAPTCHA_HOSTNAME || '',
    turnstile:input.TURNSTILE_SITEKEY || '',hcaptcha:input.HCAPTCHA_SITEKEY || ''
  })
  effective(settings,{})
  const secrets = {}
  for (const method of ['turnstile','hcaptcha']) {
    const secret = input[method.toUpperCase()+'_SECRET']
    check(!settings[method] || secret,400,'请提供已配置验证码对应的私钥')
    if (secret) secrets[method]=secret
  }
  const encrypted = await seal(input.RELEASE_ADMIN_TOKEN,secrets)
  const statements = [guard(1),
    `UPDATE gateway_config SET settings=${quote(JSON.stringify(settings))},secrets=${quote(encrypted)} WHERE id=1;`,
    `INSERT INTO products VALUES(${quote(product)},${quote(product)},${quote(repo)},1,1);`,
    `INSERT OR IGNORE INTO products SELECT DISTINCT product,product,${quote(repo)},1,0 FROM releases;`]
  for (const [node,origin] of Object.entries(origins)) {
    check(nodeName.test(node) && validOrigin(origin) && matches(tokens[node],/^[!-~]{32,2048}$/),400,'请检查节点编号、域名或密钥')
    const runtime = validate({...overrides[node]},true)
    if (input.NODE_REGIONS) {
      const allowed = regions[node] ?? []
      check(Array.isArray(allowed),400,'地区限制必须为数组')
      runtime.regions = runtime.regions ? runtime.regions.filter(code => allowed.includes(code)) : allowed
    }
    effective(settings,validate(runtime,true))
    const id = quote(node)
    statements.push(`INSERT OR IGNORE INTO download_nodes(node,instance) VALUES(${id},'');`,
      `INSERT INTO node_config(node,name,origin,digest,overrides,desired,legacy) VALUES(${id},${id},${quote(origin)},${quote(await hash(tokens[node]))},${quote(JSON.stringify(runtime))},2,1);`,
      `INSERT INTO node_products SELECT ${id},product FROM products;`)
  }
  statements.push(`INSERT INTO operations(created,action,target,revision) VALUES(${Date.now()},'导入旧配置','系统',2);`)
  return statements.join('\n')+'\n'
}

export async function rotateSQL(row,oldToken,newToken) {
  check(oldToken && newToken!==oldToken && matches(newToken,/^[!-~]{32,2048}$/),400,'请提供原密钥和不同的高强度新密钥')
  const secrets = await unseal(oldToken,row.secrets)
  const encrypted = await seal(newToken,secrets)
  return [guard(row.revision),`UPDATE gateway_config SET secrets=${quote(encrypted)} WHERE id=1;`,
    'DELETE FROM admin_sessions;',
    `INSERT INTO operations(created,action,target,revision) VALUES(${Date.now()},'轮换管理员密钥','系统',${row.revision+1});`,''].join('\n')
}

async function run() {
  const [mode,source,output,extra] = process.argv.slice(2)
  check(source && output?.endsWith('.private.sql'),400,'参数：import|rotate 输入文件 输出.private.sql [覆盖配置.json]')
  let sql
  if (mode==='import') {
    const config = source.endsWith('.toml') ? (await import('wrangler')).unstable_readConfig({config:source}).vars :
      source.endsWith('.json') ? JSON.parse(readFileSync(source,'utf8')) : parseEnv(readFileSync(source,'utf8'))
    const input = {...config}
    for (const key of ['RELEASE_ADMIN_TOKEN','NODE_TOKENS','HCAPTCHA_SECRET','TURNSTILE_SECRET']) {
      if (process.env[key]) input[key]=process.env[key]
    }
    sql = await importSQL(input,extra ? JSON.parse(readFileSync(extra,'utf8')) : {})
  } else {
    check(mode==='rotate',400,'未知操作')
    const data = JSON.parse(readFileSync(source,'utf8').replace(/^\uFEFF/,''))
    sql = await rotateSQL(data[0]?.results?.[0] ?? data,process.env.RELEASE_ADMIN_TOKEN,process.env.NEW_ADMIN_TOKEN)
  }
  writeFileSync(output,sql,{flag:'wx',mode:0o600})
  console.log('已生成受版本保护的 SQL，尚未执行。')
}

if (import.meta.main) run().catch(error => {
  console.error(error.status?error.message:'生成失败，请检查输入文件格式、密钥和输出路径。')
  process.exitCode=1
})
