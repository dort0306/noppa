const Codes=(()=>{
 const groups=typeof module==='undefined'?new Set():new Set(require('./groups.json').filter(x=>x.enabled).map(x=>x.text.toUpperCase()))
 const overlap=(a,b)=>a.start<b.end&&b.start<a.end
 const hex=/^(?:[a-f0-9]{8}|[a-f0-9]{16}|[a-f0-9]{32}|[a-f0-9]{40}|[a-f0-9]{64})$/i
 function scan(raw,es=[]){
  const result=[]
  for(const m of raw.matchAll(/(?<![a-z0-9])(?:[a-z0-9]{8}|[a-f0-9]{16}|[a-f0-9]{32}|[a-f0-9]{40}|[a-f0-9]{64})(?![a-z0-9])/ig)){
   const text=m[0],left=raw.slice(0,m.index),right=raw.slice(m.index+text.length)
   const start=Array.from(left).length,e={start,end:start+text.length,text}
   const wrapped=/[\[【(（{]\s*$/.test(left)&&/^\s*[\]】)）}]/.test(right)
   const tail=/^[\s_\]】)）}]*(?:\[?v\d+\]?)?\.\w+$/i.test(right)
   const explicit=/(?:^|[^a-z0-9])(?:crc(?:32)?|md5|sha(?:1|256)?)[_ :=-]*$/i.test(left)
   if(groups.has(text.toUpperCase())||es.some(a=>a.label==='GROUP'&&overlap(a,e)))continue
   if(!hex.test(text)){
    if(wrapped&&tail&&left.length>3&&/\d/.test(text)&&/[g-z]/i.test(text)&&!/^\d+x\d+$|^(?:[hx]26[45]|HEVC|AVC|AAC|EAC3|FLAC|DTS|WEB|BDRIP|S\d+E|\d+P)/i.test(text)&&new Set(text.toLowerCase()).size>=5)
     result.push({...e,label:'OPAQUE_ID',lock:false})
    continue
   }
   if(!explicit&&/^(19|20)\d{6}$/.test(text)){
    const date=new Date(text.slice(0,4)+'-'+text.slice(4,6)+'-'+text.slice(6))
    if(!isNaN(date)&&date.toISOString().slice(0,10).replaceAll('-','')===text)continue
   }
   const mixed=/\d/.test(text)&&/[a-f]/i.test(text)
   const tech=/(?:\d{3,4}p|\d+x\d+|[xh]26[45]|aac|flac|bdrip|hevc|ac3)/i.test(left)
   const lock=explicit||left.length>2&&(wrapped&&(tail||mixed&&tech)||mixed&&tail&&/[._ -]$/.test(left))
   result.push({...e,label:'CHECKSUM',lock,rule:'checksum_v8'})
  }
  return result
 }
 function apply(es,codes){
  const locks=codes.filter(x=>x.lock)
  return es.filter(e=>!locks.some(x=>overlap(e,x))).concat(locks.map(({lock,...e})=>e)).sort((a,b)=>a.start-b.start)
 }
 function audit(raw,es,codes=scan(raw,es)){
  const out=[]
  for(const c of codes){
   const hits=es.filter(e=>overlap(e,c))
   if(hits.some(e=>e.start===c.start&&e.end===c.end&&[c.label,'IGNORE'].includes(e.label))&&!c.lock)continue
   if(!hits.some(e=>e.start===c.start&&e.end===c.end&&e.label===c.label))
    out.push([c.lock?1:2,c.label+' '+c.text+' · '+(hits.map(e=>e.label+' '+e.text).join(' / ')||'未标')+(c.lock?'，核对校验码':'，仅候选，请核对')])
  }
  for(const e of es)if(e.label==='CHECKSUM'&&!hex.test(e.text))out.push([1,'校验码长度或字符异常 '+e.text])
  return out
 }
 return {scan,apply,audit,overlap}
})()
if(typeof module!=='undefined')module.exports=Codes
