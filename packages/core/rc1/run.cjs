// RC1 mix.cjs supplies these bindings. Use a static module instead of runtime compilation.
const assert=require('node:assert/strict'),aliases=new Map(),multi=new Set(),hash=()=>''
// Only the frozen parser fragments used by mix.cjs are retained.
const clean=s=>s.normalize('NFKC').replace(/\s+/gu,' ').trim(), norm=s=>clean(s).toLowerCase().replace(/[^\p{L}\p{N}]/gu,'')
const tech={
 RESOLUTION:/\b(?:\d{3,4}[xX×]\d{3,4}|(?:360|480|540|576|720|900|1080|1440|2160)[pi]|4K)\b/i,
 SOURCE:/BDRip|Blu-?ray|WEB[- .]?DL|WebRip|DVDRip|HDTV|BD/i,
 VIDEO:/x26[45]|H[. ]?26[45]|HEVC|AVC|AV1|(?:8|10|12)[- ]?bit|Hi10P/i,
 AUDIO:/AAC|FLAC|Opus|E?AC3|DTS|DDP(?:\d\.\d)?|MP3/i,
 SUBTITLE:/CHS|CHT|BIG5|GB|GB2312|JPSC|JPTC|ASS|SRT|简体|繁体|簡體|繁體|简繁内封|简日双语/i,
 PLATFORM:/Baha|AMZN|Netflix|B-Global|Bilibili/i,
 SPECIAL:/NCOP|NCED|OP|ED|PV|CM|OVA|OAD|SP|Menu|Trailer/i
}
function parse(r){
 const raw=r.filename,s=raw.replace(/\.[a-z0-9]{2,5}$/i,''),e=[],flags=[]
 function add(label,i,text,rule){
  if(!text||i<0||e.some(x=>i<x.end&&i+text.length>x.start))return false
  e.push({label,start:i,end:i+text.length,text,rule});return true
 }
 function matches(label,re,rule='pattern'){
  for(const m of s.matchAll(re))add(label,m.indices[1][0],m[1],rule)
 }
 const choices=[...new Set([...(aliases.get(r.work_id)||[]),r.work_title,r.work_title_zh].filter(Boolean).map(norm))].filter(x=>x.length>=2).sort((a,b)=>b.length-a.length)
 let key='',pos=[],i=0
 for(const c of s){let n=norm(c);key+=n;for(let j=0;j<n.length;j++)pos.push([i,i+c.length]);i+=c.length}
 for(const a of choices){
  let k=key.indexOf(a),found=false
  while(k>=0){
   let l=pos[k][0],h=pos[k+a.length-1][1]
   if(!/[a-z0-9]/i.test(s[l-1]||'')&&!/[a-z0-9]/i.test(s[h]||'')&&!/[\]】][\[【]/.test(s.slice(l,h))){
    let t=s.slice(l,require('./title-end.cjs')(s,l,h)).replace(/(?:[ ._-]+(?:s\d{1,2}|\d+(?:st|nd|rd|th)[ ._]season)|第[一二三四五六七八九十\d]+季)$/i,'')
    if(t&&(!/^\d+$/.test(t)||l===0&&h<s.length)){
     add('TITLE',l,t,'alias');found=true
     if(a.length<4)flags.push('short_alias')
     break
    }
   }
   k=key.indexOf(a,k+1)
  }
  if(found)break
 }
 const group=s.match(/^[\[【]([^\]】]{2,60})[\]】]/)
 if(group&&norm(group[1])===norm(r.group_name||'')&&r.group_name!=='unknown')add('GROUP',1,group[1],'group_exact')
 for(const [label,re] of Object.entries(tech)){
  const body=re.source.replaceAll('\\b','')
  matches(label,new RegExp('(?<![a-z0-9])('+body+')'+(label==='SPECIAL'?'(?![a-z])':'(?![a-z0-9])'),'dgi'),'dictionary')
 }
 matches('SEASON',/(?<![a-z0-9])(S\d{1,2}|\d+(?:st|nd|rd|th)[ ._]Season|Season[ ._]\d{1,2}|第[一二三四五六七八九十\d]+季)(?!\d)/dgi)
 matches('YEAR',/[\[(（【]((?:19|20)\d{2})[\])）】]/dg)
 matches('VERSION',/(?<=\d)(v\d+)(?![a-z0-9])/dgi)
 const has=k=>e.find(x=>x.label===k),sp=has('SPECIAL')
 if(!sp){
  matches('EPISODE',/(?:[sS]\d{1,2}|(?<![a-z0-9]))(EP?\d{1,4}(?:\.5)?)(?!\d)/dgi)
  matches('EPISODE',/第[ ]*(\d{1,4}(?:\.5)?)(?=[话話集回])/dg)
  for(const m of s.matchAll(/[\[【(](\d{1,3})(?:-|~|～)(\d{1,3})[\]】)]/dg)){
   if(+m[1]<+m[2]&&add('EPISODE',m.indices[1][0],m[1],'range'))add('EPISODE_END',m.indices[2][0],m[2],'range')
  }
  if(!has('EPISODE')) matches('EPISODE',/(?:^|[\[【(]| - |[ _])(\d{1,3}(?:\.5)?)(?=(?:v\d+)?(?:$|[\]】)]|[ _]*[\[【(]|[ _-]+END\b))/dgi,'numeric')
 }
 const title=has('TITLE'),ep=has('EPISODE')
 if(!title)flags.push('no_alias')
 if(multi.has(r.torrent_hash))flags.push('multi_work')
 if(e.filter(x=>x.label==='EPISODE').length>1)flags.push('multiple_numbers')
 if(ep&&title&&ep.start<title.end)flags.push('number_before_title')
 if(ep&&/^(?:264|265|480|720)$/.test(ep.text))flags.push('tech_number')
 if(ep?.text.includes('.'))flags.push('fraction')
 if(has('EPISODE_END'))flags.push('range')
 if(r.media_type==='movie'&&ep)flags.push('movie_number')
 if(title&&/[\p{L}]/u.test(s.slice(title.end).split(/[\[【(]/)[0].replace(/(?:S\d+E\d+|EP?\d+|\d+(?:st|nd|rd|th) Season|第.+?[季集话話]|v\d+|END)/gi,'')))flags.push('title_tail')
 const type=sp?({NCOP:'OP',NCED:'ED',OAD:'OVA',SP:'SPECIAL',CM:'PV'}[sp.text.toUpperCase()]||sp.text.toUpperCase()):ep?'EPISODE':'UNKNOWN'
 const tier=flags.some(x=>['multi_work','multiple_numbers','number_before_title','tech_number','movie_number'].includes(x))?'quarantine':!flags.length&&ep&&ep.rule==='pattern'?'silver':'bronze'
 let template='',last=0
 for(const x of e.sort((a,b)=>a.start-b.start)){
  template+=s.slice(last,x.start)+'<'+x.label+'>';last=x.end
  x.start=Array.from(s.slice(0,x.start)).length;x.end=x.start+Array.from(x.text).length
  assert.equal(Array.from(raw).slice(x.start,x.end).join(''),x.text)
 }
 template=clean(template+s.slice(last)).toLowerCase().replace(/\b[a-f0-9]{8}\b/g,'~').replace(/\d+/g,'#')
 return {id:hash(raw),raw,clean:clean(raw),entities:e,content_type:type,needs_context:!title,tier,flags,template,template_id:hash(template).slice(0,16),source:r.source,work_id:r.work_id,torrent_hash:r.torrent_hash,work_type:r.media_type}
}
module.exports=parse
