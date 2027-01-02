import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {createWindowsFetch,networkScope} from '../packages/core/network.cjs'

test('loopback, LAN and IPv4-mapped IPv6 bypass only their actual ranges',()=>{
  for (const host of ['localhost','LOCALHOST.','media.localhost','127.0.0.1','127.255.255.255','127.1','[::1]','[::ffff:127.0.0.2]'])
    assert.equal(networkScope(new URL('http://'+host+':9321')),'loopback',host)
  for (const host of ['10.0.0.1','10.255.255.255','172.16.0.0','172.31.255.255','192.168.0.1','192.168.255.255',
    '169.254.1.1','[fc00::1]','[fdff::1]','[fe80::123]','[::ffff:192.168.1.1]','nas.local'])
    assert.equal(networkScope(new URL('https://'+host)),'private',host)
  for (const host of ['172.15.255.255','172.32.0.0','192.169.0.1','11.0.0.1','127.0.0.1.example.com',
    'localhost.example.org','192.168.example.org','[2001:db8::1]','[::ffff:8.8.8.8]','api.themoviedb.org'])
    assert.equal(networkScope(new URL('https://'+host)),'internet',host)
})

test('local control traffic stays direct while an external destination uses a local HTTP proxy',async t=>{
  const requests:string[]=[]
  const proxy=createServer((req,res)=>{
    requests.push(req.url!)
    res.end('proxy')
  })
  const local=createServer((req,res)=>res.end('direct'))
  t.after(()=>{for(const server of [proxy,local]) {server.close();server.closeAllConnections()}})
  const listen=async(server:typeof proxy)=>{
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
    const address=server.address()
    assert.ok(address && typeof address!=='string')
    return 'http://127.0.0.1:'+address.port
  }
  const via=await listen(proxy),direct=await listen(local)
  const origins:string[]=[]
  const send=createWindowsFetch(async origin=>{ origins.push(origin);return via })
  const result=await send(direct+'/credential',{method:'POST',body:'fixture'})
  assert.equal(await result.text(),'direct')
  for (const path of ['/one','/two']) {
    const response=await send(new URL('http://example.invalid'+path))
    assert.equal(await response.text(),'proxy')
  }
  assert.deepEqual(origins,['http://example.invalid'])
  assert.deepEqual(requests,['http://example.invalid/one','http://example.invalid/two'])
})

test('failed proxy discovery never retries directly and shared lookup respects cancellation',async()=>{
  let calls=0
  const resolve=async()=>{
    calls++
    await new Promise(r=>setTimeout(r,20))
    throw Error('sensitive proxy settings')
  }
  const send=createWindowsFetch(resolve)
  const abort=new AbortController()
  const first=send('https://example.invalid/first',{signal:abort.signal})
  const second=send('https://example.invalid/second')
  abort.abort()
  await assert.rejects(first,{name:'AbortError'})
  await assert.rejects(second,{code:'NOPPA_PROXY_LOOKUP',message:'Windows proxy resolution failed'})
  assert.equal(calls,1)
  await assert.rejects(send('https://example.invalid/third'),{code:'NOPPA_PROXY_LOOKUP'})
  assert.equal(calls,2)
})
