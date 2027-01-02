'use strict'
const {BlockList,isIP}=require('node:net')
const {execFile}=require('node:child_process')
const {join}=require('node:path')
const {promisify}=require('node:util')
const executeFile=promisify(execFile)

// Match parsed addresses rather than prefixes. BlockList also checks IPv4-mapped
// IPv6 addresses against IPv4 ranges. A local proxy endpoint is still valid
// for a public destination: only the target goes through this test.
const loopbackAddresses=new BlockList()
loopbackAddresses.addSubnet('127.0.0.0',8)
loopbackAddresses.addAddress('::1','ipv6')
const privateAddresses=new BlockList()
privateAddresses.addAddress('0.0.0.0')
privateAddresses.addAddress('::','ipv6')
privateAddresses.addSubnet('10.0.0.0',8)
privateAddresses.addSubnet('172.16.0.0',12)
privateAddresses.addSubnet('192.168.0.0',16)
privateAddresses.addSubnet('169.254.0.0',16)
privateAddresses.addSubnet('fc00::',7,'ipv6')
privateAddresses.addSubnet('fe80::',10,'ipv6')

function networkScope(url) {
  const normalizedHost=url.hostname.replace(/^\[|\]$/g,'').replace(/\.$/,'')
  if (normalizedHost==='localhost' || normalizedHost.endsWith('.localhost')) return 'loopback'
  const ipVersion=isIP(normalizedHost)
  if (!ipVersion) return normalizedHost.endsWith('.local') ? 'private' : 'internet'
  const addressFamily=ipVersion===6?'ipv6':'ipv4'
  if (loopbackAddresses.check(normalizedHost,addressFamily)) return 'loopback'
  return privateAddresses.check(normalizedHost,addressFamily)?'private':'internet'
}

// Windows PowerShell runs on .NET Framework. Resolve the signed-in user's
// Internet Options (including PAC and exceptions) without passing API tokens,
// queries, or token-bearing danmu paths to the resolver.
const proxyDiscoveryScript=[
  "$ErrorActionPreference='Stop'",
  '$target=[uri]$env:NOPPA_ORIGIN',
  '$proxy=[System.Net.WebRequest]::GetSystemWebProxy().GetProxy($target)',
  "if ($null -eq $proxy -or $proxy -eq $target) { 'DIRECT' } else { $proxy.AbsoluteUri }"
].join(';')
async function windowsProxy(origin) {
  const {SystemRoot,WINDIR,TEMP,TMP,USERPROFILE,LOCALAPPDATA,APPDATA}=process.env
  const powershellExecutable=join(SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
  const {stdout}=await executeFile(powershellExecutable,['-NoProfile','-NonInteractive','-Command',proxyDiscoveryScript],{
    windowsHide:true,timeout:6000,maxBuffer:8192,
    env:{SystemRoot,WINDIR,TEMP,TMP,USERPROFILE,LOCALAPPDATA,APPDATA,NOPPA_ORIGIN:origin}
  })
  const routeText=stdout.trim()
  if (routeText==='DIRECT') return null
  const proxyUrl=new URL(routeText)
  if (!['http:','https:'].includes(proxyUrl.protocol)) throw Error('Unsupported proxy protocol')
  return proxyUrl.href
}

// One lookup per origin per minute. A cancelled request must not cancel an
// in-flight resolution shared by another caller. Failed resolutions are evicted.
function createWindowsFetch(resolve=windowsProxy) {
  const proxyRoutes=new Map()
  const proxyAgents=new Map()
  let directAgent
  function routeFor(origin) {
    const cachedRoute=proxyRoutes.get(origin)
    if (cachedRoute && cachedRoute.expiry>Date.now()) return cachedRoute.result
    const routePromise=Promise.resolve().then(()=>resolve(origin))
    // Cache the in-flight promise so simultaneous requests share one lookup,
    // but evict failed lookups immediately to allow a later retry.
    proxyRoutes.set(origin,{expiry:Date.now()+60000,result:routePromise})
    routePromise.catch(()=>{if (proxyRoutes.get(origin)?.result===routePromise) proxyRoutes.delete(origin)})
    return routePromise
  }
  return async function windowsFetch(input,options={}) {
    const targetUrl=new URL(typeof input==='string' || input instanceof URL ? input : input.url)
    const signal=options.signal || input.signal
    signal?.throwIfAborted()
    let proxyUrl=null
    if (networkScope(targetUrl)==='internet') {
      let abortHandler
      try {
        const routePromise=routeFor(targetUrl.origin)
        proxyUrl=signal ? await Promise.race([routePromise,new Promise((_,reject)=>{
          abortHandler=()=>reject(signal.reason)
          signal.addEventListener('abort',abortHandler,{once:true})
        })]) : await routePromise
      } catch {
        signal?.throwIfAborted()
        throw Object.assign(Error('Windows proxy resolution failed'),{code:'NOPPA_PROXY_LOOKUP'})
      } finally {
        if (abortHandler) signal.removeEventListener('abort',abortHandler)
      }
    }
    // Load only for actual network operations so offline CLI use stays independent.
    const {Agent,ProxyAgent}=require('undici')
    directAgent ??=new Agent()
    if (proxyUrl && !proxyAgents.has(proxyUrl)) {
      proxyAgents.set(proxyUrl,new ProxyAgent({uri:proxyUrl,proxyTunnel:false}))
      // Bound cached agents per process. Closing the evicted agent is best
      // effort; requests already using it retain their original dispatcher.
      if (proxyAgents.size>8) {
        const [evictedProxy,evictedAgent]=proxyAgents.entries().next().value
        proxyAgents.delete(evictedProxy)
        void evictedAgent.close().catch(()=>{})
      }
    }
    // Always supply a dispatcher, even for DIRECT. Otherwise environment proxy
    // variables can put loopback control requests on an external proxy.
    try {
      return await fetch(input,{...options,dispatcher:proxyUrl?proxyAgents.get(proxyUrl):directAgent,redirect:'error'})
    } catch (requestError) {
      signal?.throwIfAborted()
      if (proxyUrl) throw Object.assign(Error('Windows proxy request failed'),{code:'NOPPA_PROXY_REQUEST'})
      throw requestError
    }
  }
}
const networkFetch=process.platform==='win32'?createWindowsFetch():fetch
module.exports={networkFetch,networkScope,createWindowsFetch,windowsProxy}
