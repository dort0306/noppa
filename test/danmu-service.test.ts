import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { createServer } from 'node:http'

const {serviceRoot,danmu}=createRequire(import.meta.url)('../apps/desktop/service.cjs')
const provider={address:'https://example.invalid/demo',auto:true}
test('danmu root accepts HTTPS token paths and HTTP loopback only',()=>{
  assert.equal(serviceRoot('http://127.0.0.1:9321/test/'),'http://127.0.0.1:9321/test/')
  for (const root of ['http://example.invalid','https://example.invalid/?q=1','https://name@example.invalid','file:///example'])
    assert.throws(()=>serviceRoot(root))
})

test('disabled matching sends nothing, unique S/E match downloads XML below the token path',async()=>{
  const paths:string[]=[]
  const request=(url:URL,options:RequestInit)=>{
    paths.push(url.pathname+url.search)
    assert.equal(options.redirect,'error')
    if (options.method==='POST') {
      assert.deepEqual(JSON.parse(String(options.body)),{fileName:'Example S02E03'})
      return Response.json({success:true,isMatched:true,matches:[{episodeId:42}]})
    }
    return new Response('<i/>')
  }
  const item={title:'Example',season:2,episode:3,filename:'unused.mkv'}
  assert.equal(await danmu({...provider,auto:false},'auto',item,request),null)
  assert.deepEqual(paths,[])
  assert.equal(await danmu(provider,'auto',item,request),'<i/>')
  assert.deepEqual(paths,['/demo/api/v2/match','/demo/api/v2/comment/42?format=xml'])
  await assert.rejects(danmu(provider,'load',{id:'../invalid'},request))
})

test('seasonless matches use episode filter and preserve ambiguous choices for manual search',async()=>{
  const paths:string[]=[]
  const request=(url:URL)=>{
    paths.push(url.search)
    return Response.json({animes:[{animeTitle:'示例',episodes:[{episodeId:'64'},{episodeId:65}]}]})
  }
  assert.equal(await danmu(provider,'auto',{title:'示例',episode:3},request),null)
  assert.equal((await danmu(provider,'search',{title:'示例'},request)).length,2)
  assert.deepEqual(paths,['?anime=%E7%A4%BA%E4%BE%8B&episode=3','?anime=%E7%A4%BA%E4%BE%8B'])
})

test('loopback deployment searches a title and returns playable XML for a selected episode',async t=>{
  const xml='<i><d p="1,1,25,16777215">Hello</d></i>'
  const server=createServer((req,res)=>{
    if (req.url==='/demo/api/v2/search/episodes?anime=Test+Show')
      return res.end(JSON.stringify({animes:[{animeTitle:'Test Show',episodes:[{episodeId:23,episodeTitle:'One'}]}]}))
    if (req.url==='/demo/api/v2/comment/23?format=xml') return res.end(xml)
    res.writeHead(404).end()
  })
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>{server.close()})
  const address=server.address()
  assert.ok(address && typeof address!=='string')
  const config={address:'http://127.0.0.1:'+address.port+'/demo',auto:false}
  const rows=await danmu(config,'search',{title:'Test Show'})
  assert.deepEqual(rows,[{id:'23',title:'Test Show',label:'One'}])
  assert.equal(await danmu(config,'load',{id:rows[0].id}),xml)
  await assert.rejects(danmu(config,'load',{id:'99'}))
})
