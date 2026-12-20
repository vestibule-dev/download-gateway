export const systems = {windows:'Windows',macos:'macOS',linux:'Linux',android:'Android',ios:'iOS'}
export const architectures = {x64:'x64',arm64:'ARM64',x86:'x86',arm:'ARM 32-bit'}

export function detect({platform='',architecture='',bitness='',wow64=false,ua='',touch=0}) {
  const source = platform || ua
  let os = null
  if (/Android/i.test(source)) os = 'android'
  else if (/iPhone|iPad|iPod|\biOS\b/i.test(source) || (/Mac/i.test(source) && touch>1)) os = 'ios'
  else if (/Windows|Win32|Win64/i.test(source)) os = 'windows'
  else if (/Macintosh|Mac OS|macOS|MacIntel/i.test(source)) os = 'macos'
  else if (/Linux/i.test(source) && !/CrOS/i.test(ua)) os = 'linux'
  let arch = null
  if (/^(arm64|aarch64)$/i.test(architecture)) arch = 'arm64'
  else if (/^(x64|x86_64|amd64)$/i.test(architecture) || wow64) arch = 'x64'
  else if (/^(arm|x86)$/i.test(architecture) && ['32','64'].includes(bitness)) {
    arch = architecture.toLowerCase()==='arm' ? (bitness==='64'?'arm64':'arm') : (bitness==='64'?'x64':'x86')
  } else if (/\b(arm64|aarch64)\b/i.test(ua)) arch = 'arm64'
  else if (os!=='macos' && /\b(x86_64|amd64|win64; x64|wow64)\b/i.test(ua)) arch = 'x64'
  else if (/\b(i[3-6]86|armv7l)\b/i.test(ua)) arch = /armv7l/i.test(ua)?'arm':'x86'
  return {os,arch}
}

export function fromRequest(headers) {
  const hint = name => (headers.get(`sec-ch-ua-${name}`) || '').replaceAll('"','')
  return detect({platform:hint('platform'),architecture:hint('arch'),bitness:hint('bitness'),
    wow64:hint('wow64')==='?1',ua:headers.get('user-agent') || ''})
}

export function selectRelease(rows, options) {
  const {os,arch,version} = options
  return rows.find(row => row.os===os && row.arch===arch && (!version || row.version===version))
}
