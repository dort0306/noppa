function device(text){return /^(?:PSP|PSV|PC)(?:[ _-]Compatible)?$/i.test(text)}
function canonical(e){
 if(e.label==='ALT_TITLE')return 'TITLE'
 if(e.label==='RESOLUTION'&&device(e.text))return 'DEVICE_PROFILE'
 return e.label
}
function prefix(raw){return raw.match(/^[\[【]([^\]】]+)[\]】]/u)?.[1]}
function candidate(raw,es,word){
 return prefix(raw)?.toLowerCase()===word.toLowerCase()&&es.some(e=>e.label==='TITLE'&&e.start>Array.from(word).length+1)&&!es.some(e=>e.start<=Array.from(word).length)
}
function enrich(x,aliases=[],groups=['推しの子']){
 const es=x.entities.slice(),raw=x.raw
 function put(label,text,i,rule){
 const start=Array.from(raw.slice(0,i)).length,end=start+Array.from(text).length
 if(!text||es.some(e=>e.start<end&&e.end>start))return
 es.push({label,text,start,end,rule})
 }
 for(const word of groups)if(candidate(raw,es,word))put('GROUP',prefix(raw),1,'v3_context')
 const blocks=[...raw.matchAll(/[\[【(]([^\]】)\[【(]+)[\]】)]/gu)]
 for(const b of blocks){
 const t=b[1],i=b.index+1
 if(b.index>0&&/^(?:psp|psv|pc)(?:[ _-]compatible|[&+._ -](?:psp|psv|pc|mp4|avc|h264|\d{3,4}p?))*$/i.test(t)){
 for(const m of t.matchAll(/(?:psp|psv|pc)(?:[ _-]compatible)?/gi))put('DEVICE_PROFILE',m[0],i+m.index,'v3_profile')
 }
 }
 const norm=s=>s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'')
 const titles=es.filter(e=>e.label==='TITLE')
 const known=new Set(aliases.map(norm))
 for(const b of blocks){
 const t=b[1].trim(),i=b.index+1+b[1].indexOf(t),k=norm(t)
 if(!b.index||k.length<2||!/\p{L}/u.test(t)||titles.some(e=>norm(e.text)===k))continue
 const adjacent=titles.some(e=>{
 const start=Array.from(raw.slice(0,i)).length,end=start+Array.from(t).length
 const gap=Array.from(raw).slice(Math.min(e.end,end),Math.max(e.start,start)).join('')
 return /^[\]】)]\s*[\[【(]$/.test(gap)&&/\p{Script=Han}/u.test(e.text)!==/\p{Script=Han}/u.test(t)
 })
 const layout=adjacent&&es.some(e=>e.label==='GROUP'&&e.start===1)&&es.some(e=>e.label==='EPISODE'&&e.start>Array.from(raw.slice(0,i)).length)&&/^[\p{L}\p{N} _.,'’!?:~&\-]+$/u.test(t)&&!/(?:rip|web|sub|raws|season|字幕|新番|特典|剧场版|劇場版|版$|^SP$|^OVA|^TV$|^END|^DVD|^BD|^GB|^CH|^EP\d)/i.test(t)
 if(adjacent&&(known.has(k)||layout&&k.length>=3))put('TITLE',t,i,known.has(k)?'v3_alias':'v3_parallel')
 }
 return es.sort((a,b)=>a.start-b.start)
}
if(typeof module!=='undefined')module.exports={device,canonical,enrich,candidate}
