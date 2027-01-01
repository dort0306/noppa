import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { crc32 } from 'node:zlib'

// noppa-parser v0.1.0-rc.1, 772a5c49d3c959e8a10284f4a7940d2e0521d662.
// The CPU path uses train.py's encoder and CRF, mix.cjs joint rules and predict.py language fix.
export const processor = 'noppa-parser@0.1.0-rc.1/cpu'
type Span = [number,number,string]
type Entity = {start:number,end:number,label:string}
const require = createRequire(import.meta.url)
const labels = 'TITLE GROUP VIDEO RESOLUTION EPISODE SUBTITLE AUDIO SPECIAL SOURCE VERSION SEASON'.split(' ')
const tags = ['O',...labels.flatMap(name=>['B-'+name,'I-'+name])]
const k = tags.length

/** Validate the frozen file before interpreting its two little-endian F32 tensors. */
function load() {
  const bytes = readFileSync(new URL('./rc1/crf.safetensors',import.meta.url))
  if (createHash('sha256').update(bytes).digest('hex')!=='cf621104b28efcc56ef8fb1af9dc7fd796795bfcb1cede75379f1d28bb515f80')
    throw Error('Invalid RC1 weights')
  const start = 8+Number(bytes.readBigUInt64LE())
  const header = JSON.parse(bytes.toString('utf8',8,start))
  if (JSON.stringify(JSON.parse(header.__metadata__.rc1).tags)!==JSON.stringify(tags)) throw Error('Invalid RC1 tags')
  function tensor(key:string,rows:number) {
    const {dtype,shape,data_offsets:[a,b]}=header[key]
    if (dtype!=='F32' || shape[0]!==rows || shape[1]!==k || b-a!==rows*k*4) throw Error('Invalid tensor')
    return Float32Array.from({length:rows*k},(_,i)=>bytes.readFloatLE(start+a+4*i))
  }
  return {
    emb:tensor('weights.emb.weight',4096),tr:tensor('weights.tr',k),
    parse:require('./rc1/run.cjs') as (input:{filename:string})=>unknown,
    enrich:require('./rc1/rules.js').enrich as (x:unknown)=>Entity[],
    merge:require('./rc1/hybrid.cjs') as (s:string,r:Entity[],p:Span[])=>Entity[],
  }
}
let cached:ReturnType<typeof load>|undefined

// Match Python's string representations, including capitalization of boolean features.
const bool=(v:boolean)=>v?'True':'False'
function shape(w:string) {
  if (/^[0-9]+$/.test(w)) return 'num'+Math.min(5,w.length)
  if (!/^\p{L}+$/u.test(w)) return w
  return (/^[a-z]+$/i.test(w)?'latin':'unicode')+bool(/^\p{Lu}+$/u.test(w))+bool(/^[\p{Lu}\p{Lt}]\p{Ll}*$/u.test(w))
}

function features(words:string[],i:number,depth:number) {
  const w=words[i],lower=w.toLowerCase()
  const values=[lower,shape(w),Math.min(i,6),Math.min(words.length-i,6),Math.min(depth,6),
    Array.from(w).length,lower.slice(0,2),lower.slice(-2)]
  for (const j of [i-2,i-1,i+1,i+2]) {
    const a=words[j]??'<edge>'
    values.push(a.toLowerCase(),shape(a))
  }
  values.push(bool(/^[IVX]+$/.test(w)),bool(/^(s|season|ova|oad|sp|special|episode|short)$/i.test(w)),
    bool(/^[0-9]{2}$/.test(w)),bool(i<4),bool(words.slice(i+1,i+3).includes(']')),
    bool(['[','【','('].includes(words[i-1])),bool(words.slice(i+1,i+6).some(a=>/^[0-9]{2}$/.test(a))),
    bool(/^[A-Z]{2,}$/.test(w)))
  return values.map((value,j)=>1+crc32(j+':'+value)%4095)
}

/** Viterbi with no boundary potentials. Ties choose the first state as in torch.max. */
function decode(words:string[],model:ReturnType<typeof load>) {
  const back = new Uint8Array(words.length*k)
  let scores=new Float32Array(k),depth=0
  for (const [i,w] of words.entries()) {
    const next=new Float32Array(k)
    for (const row of features(words,i,depth)) {
      for (let j=0;j<k;j++) next[j]+=model.emb[row*k+j]
    }
    if (['[','【','('].includes(w)) depth++
    if (i) for (let j=0;j<k;j++) {
      let best=-Infinity
      for (let prev=0;prev<k;prev++) {
        const score=Math.fround(scores[prev]+model.tr[prev*k+j])
        if (score>best) {best=score;back[i*k+j]=prev}
      }
      next[j]+=best
    }
    scores=next
  }
  let state=scores.indexOf(Math.max(...scores))
  const path=new Uint8Array(words.length)
  for (let i=words.length-1;i>=0;i--) {
    path[i]=state
    state=back[i*k+state]
  }
  const spans:Span[]=[]
  let start=0
  for (const [i,word] of words.entries()) {
    const end=start+Array.from(word).length
    const tag=tags[path[i]],label=tag.slice(2),last=spans.at(-1)
    if (tag.startsWith('I-') && last?.[2]===label && last[1]===start) last[1]=end
    else if (path[i]) spans.push([start,end,label])
    start=end
  }
  return spans
}

/** Return upstream code point spans and UTF-16 boundaries for the catalog. */
export function infer(raw:string) {
  const model=cached??=load()
  const words=raw.match(/[a-zA-Z]+|[0-9]+|./gsu)??[]
  const predicted=decode(words,model)
  const prefix=Array.from(raw.match(/^(?:\[[^\]]+\]|【[^】]+】)/u)?.[0]??'').length
  const filtered=predicted.filter(([,h,t])=>!(t==='TITLE' && h<=prefix &&
    predicted.some(([a,,kind])=>kind==='TITLE' && a>=prefix)))
  let spans:Span[]=model.merge(raw,model.enrich(model.parse({filename:raw})),filtered)
    .map(e=>[e.start,e.end,e.label])
  if (raw.startsWith('[') && prefix && predicted.some(([,h,t])=>t==='TITLE' && h<=prefix) &&
      spans.some(([l,h,t])=>t==='TITLE' && l>=prefix && spans.some(([u,,kind])=>kind==='EPISODE' && u>=h)))
    spans=[[1,prefix-1,'GROUP'],...spans.filter(e=>e[0]>=prefix)]

  const offsets=[0]
  for (const c of raw) offsets.push(offsets.at(-1)!+c.length)
  const languages=/(?<![a-z0-9])(?:(?:chs|cht|big5|gb|sc|tc|jp[n]?|chi)(?:[&＆_+](?:chs|cht|big5|gb|sc|tc|jp[n]?|chi))+|multi-subs?)(?![a-z0-9])|[简簡繁中][日繁]日?/giu
  for (const m of raw.matchAll(languages)) {
    const l=offsets.indexOf(m.index),h=offsets.indexOf(m.index+m[0].length)
    const overlaps=spans.filter(([a,b])=>a<h && b>l)
    if (overlaps.some(e=>!['SUBTITLE','AUDIO_LANG'].includes(e[2]))) continue
    if (!overlaps.length && !/^[\]】) ._]|^内|^雙|^双|^$/.test(raw.slice(offsets[h]))) continue
    spans=spans.filter(e=>!overlaps.includes(e))
    spans.push([l,h,'SUBTITLE'])
  }
  return {spans:spans.sort((a,b)=>a[0]-b[0]),offsets}
}
