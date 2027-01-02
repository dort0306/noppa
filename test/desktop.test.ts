import test from 'node:test'
import assert from 'node:assert/strict'
import { byteRange, MediaEngine } from '../apps/desktop/media.ts'
import type { EngineEvent } from '../packages/core/controller.ts'

test('desktop byte ranges are inclusive, clipped and reject invalid seeks',()=>{
  assert.deepEqual(byteRange(10),{start:0,end:9})
  assert.deepEqual(byteRange(10,'bytes=3-'),{start:3,end:9})
  assert.deepEqual(byteRange(10,'bytes=8-12'),{start:8,end:9})
  for (const header of ['bytes=10-','bytes=5-4','bytes=0-1,3-4','bytes=-1'])
    assert.equal(byteRange(10,header),undefined)
})

test('desktop loads expose only opaque media URLs and retire their event streams',()=>{
  const events:EngineEvent[] = []
  const engine = new MediaEngine()
  const request = {session:'one',path:'private/title.MKV',resumeMs:1500,startMs:1000,endMs:3000}
  engine.open(request,event=>events.push(event))
  assert.deepEqual(engine.describe(),{key:engine.key,media:engine.key+'.mkv',resumeMs:1500,startMs:1000,endMs:3000})
  engine.fact('started')
  assert.equal(engine.fact('progress',-1),false)
  assert.equal(engine.fact('unknown'),false)
  engine.fact('progress',1600)
  engine.stop()
  engine.dispose()
  // Even another part of the same item must receive a distinct capability.
  assert.notEqual(new MediaEngine().key,engine.key)
  assert.equal(engine.describe(),undefined)
  assert.equal(engine.fact('ended',3000),false)
  assert.deepEqual(events.map(e=>[e.session,e.seq,e.kind]),[
    ['one',1,'started'],['one',2,'progress'],['one',3,'stopped']
  ])
})
