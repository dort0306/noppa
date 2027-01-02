'use strict'
const {BlockList,isIP}=require('node:net')
const {execFile}=require('node:child_process')
const {join}=require('node:path')
const {promisify}=require('node:util')
const execute=promisify(execFile)

// Match parsed addresses rather than prefixes. BlockList also checks IPv4-mapped
// IPv6 addresses against IPv4 ranges. A local proxy endpoint is still valid
// for a public destination: only the target goes through this test.
const loopback=new BlockList()
loopback.addSubnet('127.0.0.0',8)
loopback.addAddress('::1','ipv6')
const privateNet=new BlockList()
privateNet.addAddress('0.0.0.0')
privateNet.addAddress('::','ipv6')
privateNet.addSubnet('10.0.0.0',8)
privateNet.addSubnet('172.16.0.0',12)
privateNet.addSubnet('192.168.0.0',16)
privateNet.addSubnet('169.254.0.0',16)
privateNet.addSubnet('fc00::',7,'ipv6')
privateNet.addSubnet('fe80::',10,'ipv6')

function networkScope(url) {
  const host=url.hostname.replace(/^\[|\]$/g,'').replace(/\.$/,'')
  if (host==='localhost' || host.endsWith('.localhost')) return 'loopback'
  const version=isIP(host)
  if (!version) return host.endsWith('.local') ? 'private' : 'internet'
  const family=version===6?'ipv6':'ipv4'
  if (loopback.check(host,family)) return 'loopback'
  return privateNet.check(host,family)?'private':'internet'
}

// Windows PowerShell runs on .NET Framework. Resolve the signed-in user's
// Internet Options (including PAC and exceptions) without passing API tokens,
// queries, or token-bearing danmu paths to the resolver.
const script=[
  "$ErrorActionPreference='Stop'",
  '$target=[uri]$env:NOPPA_ORIGIN',
  '$proxy=[System.Net.WebRequest]::GetSystemWebProxy().GetProxy($target)',
  "if ($null -eq $proxy -or $proxy -eq $target) { 'DIRECT' } else { $proxy.AbsoluteUri }"
].join(';')
async function windowsProxy(origin) {
  const {SystemRoot,WINDIR,TEMP,TMP,USERPROFILE,LOCALAPPDATA,APPDATA}=process.env
  const exe=join(SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
  const {stdout}=await execute(exe,['-NoProfile','-NonInteractive','-Command',script],{
    windowsHide:true,timeout:6000,maxBuffer:8192,
    env:{SystemRoot,WINDIR,TEMP,TMP,USERPROFILE,LOCALAPPDATA,APPDATA,NOPPA_ORIGIN:origin}
  })
  const route=stdout.trim()
  if (route==='DIRECT') return null
  const proxy=new URL(route)
  if (!['http:','https:'].includes(proxy.protocol)) throw Error('Unsupported proxy protocol')
  return proxy.href
}

// One lookup per origin per minute. A cancelled request must not cancel an
// in-flight resolution shared by another caller. Failed resolutions are evicted.
function createWindowsFetch(resolve=windowsProxy) {
  const routes=new Map()
  const agents=new Map()
  let direct
  function routeFor(origin) {
    const cached=routes.get(origin)
    if (cached && cached.expiry>Date.now()) return cached.result
    const result=Promise.resolve().then(()=>resolve(origin))
    routes.set(origin,{expiry:Date.now()+60000,result})
    result.catch(()=>{if (routes.get(origin)?.result===result) routes.delete(origin)})
    return result
  }
  return async function windowsFetch(input,options={}) {
    const url=new URL(typeof input==='string' || input instanceof URL ? input : input.url)
    const signal=options.signal || input.signal
    signal?.throwIfAborted()
    let proxy=null
    if (networkScope(url)==='internet') {
      let abort
      try {
        const result=routeFor(url.origin)
        proxy=signal ? await Promise.race([result,new Promise((_,reject)=>{
          abort=()=>reject(signal.reason)
          signal.addEventListener('abort',abort,{once:true})
        })]) : await result
      } catch {
        signal?.throwIfAborted()
        throw Object.assign(Error('Windows proxy resolution failed'),{code:'NOPPA_PROXY_LOOKUP'})
      } finally {
        if (abort) signal.removeEventListener('abort',abort)
      }
    }
    // Load only for actual network operations so offline CLI use stays independent.
    const {Agent,ProxyAgent}=require('undici')
    direct ??=new Agent()
    if (proxy && !agents.has(proxy)) {
      agents.set(proxy,new ProxyAgent({uri:proxy,proxyTunnel:false}))
      if (agents.size>8) {
        const [key,old]=agents.entries().next().value
        agents.delete(key)
        void old.close().catch(()=>{})
      }
    }
    // Always supply a dispatcher, even for DIRECT. Otherwise environment proxy
    // variables can put loopback control requests on an external proxy.
    try {
      return await fetch(input,{...options,dispatcher:proxy?agents.get(proxy):direct,redirect:'error'})
    } catch (error) {
      signal?.throwIfAborted()
      if (proxy) throw Object.assign(Error('Windows proxy request failed'),{code:'NOPPA_PROXY_REQUEST'})
      throw error
    }
  }
}
const networkFetch=process.platform==='win32'?createWindowsFetch():fetch
module.exports={networkFetch,networkScope,createWindowsFetch,windowsProxy}
