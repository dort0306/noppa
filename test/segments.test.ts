import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { Library } from '../packages/core/index.ts'

// Exercise both real adapters against the same generated file in independent CLI processes.
for (const engine of ['mpv','native']) test('A10 real ranges '+engine,{skip:process.env.NOPPA_SEGMENTS!=='1'},t=>{
  const dir=mkdtempSync(join(tmpdir(),'segments-'))

  const root=join(dir,'media')
  mkdirSync(root)
  const db=join(dir,'db')
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=320x180:rate=30',
    '-t','8','-c:v','mpeg4',join(root,'show.mp4')])
  const lib=new Library(db)
  t.after(()=>{lib.close(); rmSync(dir,{recursive:true,force:true,maxRetries:3})})
  return (async()=>{
    await lib.scan(String(lib.add(root).id))
    await lib.worker()
    assert.ok(lib.jobs().every(j=>j.state==='done'),JSON.stringify(lib.jobs()))
    const asset=String(lib.list()[0].asset)
    const {item}=lib.arrange({title:'Combined',label:'cut',parts:[
      {asset,startMs:1000,endMs:3000},{asset,startMs:4000,endMs:6500}]})
    const plan=lib.plan(item)
    lib.report(plan.session,1,'paused',500,plan.parts[0].binding)
    execFileSync(process.execPath,['apps/cli/main.ts','play',item,...(engine==='native'?['--engine','native']:[])],
      {timeout:30000,env:{...process.env,NOPPA_HEADLESS:'1',NOPPA_OBSERVE:'1',NOPPA_DB:db},stdio:['ignore','pipe','inherit']})
    assert.equal(lib.history(item)?.watched,1)
    assert.equal(lib.plan(item).resumeMs,1000)
  })()
})
