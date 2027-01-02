import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { bundle, runtime, inferenceBackend, installInference, localReview, releaseInference,
  withFallback, type Outcome } from '../packages/core/inference.ts'
import { Session } from '../packages/core/inference-session.ts'

const raw='[🌙] Example - 01.mkv'
const signal=new AbortController().signal

test('resident pipe reuses the child, enforces one request and closes on idle',async()=>{
  const ready={v:1,type:'ready',backend:'cpu',bundle,runtime}
  const child=spawn(process.execPath,['-e',`
    console.log(JSON.stringify(${JSON.stringify(ready)}))
    let count=0
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      console.log(JSON.stringify({count:++count,id:JSON.parse(line).id}))
    })
  `],{windowsHide:true})
  const session=new Session(child,'cpu',{ready,idle:100,startup:5000,request:2000,decode:(msg,task)=>{
    assert.deepEqual(msg,{count:task.revision,id:task.id})
    return {status:'ok',spans:[]}
  }})
  const first=session.request({raw,id:'one',revision:1},signal)
  assert.equal((await session.request({raw,id:'skip',revision:3},signal)).status,'busy')
  assert.equal((await first).status,'ok')
  assert.equal((await session.request({raw,id:'two',revision:2},signal)).status,'ok')
  await delay(220)
  await session.closed
  assert.equal(child.exitCode,0)
  assert.equal(session.alive,false)
})

test('only recoverable CUDA failures release the GPU then retry once on CPU',async()=>{
  for (const status of ['startup','backend','timeout','unavailable','cancelled','too-long','protocol'] as const) {
    const order:string[]=[]
    const result=await withFallback(async()=>({status}),async()=>{
      order.push('cpu')
      return {status:'backend'}
    },signal,async()=>{order.push('release')})
    const retry=['startup','backend','timeout','unavailable'].includes(status)
    assert.deepEqual(order,retry?['release','cpu']:[])
    assert.equal(result.status,retry?'backend':status)
  }
  const cancelled=new AbortController()
  const outcome=await withFallback(async()=>({status:'backend'}),async()=>assert.fail(),
    cancelled.signal,async()=>cancelled.abort())
  assert.equal(outcome.status,'cancelled')
})

test('real CUDA resident requests, idle exit and missing add-on CPU fallback',
  {skip:!process.env.NOPPA_TEST_INFERENCE_ARCHIVE || !process.env.NOPPA_TEST_CUDA_ADDON},async t=>{
    const store=await mkdtemp(join(tmpdir(),'noppa-hot-'))
    const oldStore=process.env.NOPPA_INFERENCE_STORE,oldCuda=process.env.NOPPA_CUDA_ADDON
    t.after(async()=>{
      await releaseInference()
      if (oldStore) process.env.NOPPA_INFERENCE_STORE=oldStore
      else delete process.env.NOPPA_INFERENCE_STORE
      if (oldCuda) process.env.NOPPA_CUDA_ADDON=oldCuda
      else delete process.env.NOPPA_CUDA_ADDON
      await rm(store,{recursive:true,force:true})
    })
    process.env.NOPPA_INFERENCE_STORE=store
    process.env.NOPPA_CUDA_ADDON=process.env.NOPPA_TEST_CUDA_ADDON
    assert.equal((await installInference(process.env.NOPPA_TEST_INFERENCE_ARCHIVE!,signal)).status,'ready')
    for (const backend of ['cuda','cpu']) {
      const start=performance.now()
      const run=async(id:string):Promise<Outcome>=>localReview({raw,id,revision:1},signal)
      const first=await run(backend+'1')
      const warm=performance.now()
      const second=await run(backend+'2')
      t.diagnostic(JSON.stringify({backend,coldMs:warm-start,warmMs:performance.now()-warm}))
      assert.deepEqual(first,{status:'ok',backend,spans:[{value:'Example',start:5,end:12}]})
      assert.deepEqual(second,first)
      assert.equal(inferenceBackend(),backend)
      if (backend==='cuda') {
        await delay(32000)
        assert.equal(inferenceBackend(),null)
        process.env.NOPPA_CUDA_ADDON=join(store,'missing-addon')
      }
    }
  })
