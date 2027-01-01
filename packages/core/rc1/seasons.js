const Seasons=(()=>{
 const roman='I II III IV V VI VII VIII IX X XI XII XIII XIV XV XVI XVII XVIII XIX XX'.split(' ')
 const special={
 OVA:['OVA','OAV'],OAD:['OAD'],ONA:['ONA'],SHORT:['Short Episode','Short Animation','短篇动画','短篇動畫','ショートアニメ'],MINI:['Mini Anime','ミニアニメ'],
 EXTRA:['Extra Episode','番外編','番外篇','番外编','映像特典','EX'],BONUS:['Bonus Episode'],SIDE_STORY:['Side Story','Another Story','外伝','外传'],
 SPECIAL:['Special Episode','Special','SP','特別編','特別篇','特别篇','特别编'],RECAP:['総集編','总集篇','总集编','總集篇','Recap'],UNAIRED:['未放送','未播出','Unaired'],
 OP:['OP','NCOP'],ED:['ED','NCED'],PV:['PV','CM','Promotional Video'],TRAILER:['Trailer'],MENU:['Menu'],MAKING:['Making'],INTERVIEW:['Interview','Cast Interview']}
 const norm=t=>t.normalize('NFKC').toUpperCase().replace(/[ ._-]+/g,' ').trim()
 const dict=new Map(Object.entries(special).flatMap(([k,v])=>v.map(t=>[norm(t),k])))
 const auto=[...dict.keys()].filter(t=>!['EX','OP','ED','PV','TRAILER','MENU','MAKING','INTERVIEW'].includes(t)&&!['OP','ED','PV','TRAILER','MENU','MAKING','INTERVIEW'].includes(dict.get(t))).sort((a,b)=>b.length-a.length)
 const phrase=new RegExp('(?<![a-z0-9])(?:'+auto.filter(t=>/^[A-Z]/.test(t)).map(t=>t.replaceAll(' ','[ ._-]+')).join('|')+')(?![a-z])|'+auto.filter(t=>!/^[A-Z]/.test(t)).join('|'),'ig')
 function number(t){
  const v=norm(t).replace(/第 +/,"第").replace(/ +([季期])/,"$1").replace(/^(?:第|SEASON *|S(?=\d))/,'').replace(/(?:(?:ST|ND|RD|TH)? *SEASON|ST|ND|RD|TH|季|期)$/,'').trim()
  if(/^\d{1,2}$/.test(v))return +v
  if(roman.includes(v))return roman.indexOf(v)+1
  const d='零一二三四五六七八九'
  if(/^[一二三四五六七八九]?十[一二三四五六七八九]?$/.test(v)){const [a,b]=v.split('十');return (a?d.indexOf(a):1)*10+(b?d.indexOf(b):0)}
  return v.length===1&&d.includes(v)?d.indexOf(v):null
 }
 function info(es){
  const nums=new Set(es.filter(e=>e.label==='SEASON').map(e=>number(e.text)))
  const kinds=new Set(es.filter(e=>e.label==='SPECIAL').map(e=>dict.get(norm(e.text).replace(/ *\d+$/,''))||'UNKNOWN'))
  return {season_number:nums.size===1?[...nums][0]:null,special_type:kinds.size>1?'MULTIPLE':[...kinds][0]??null}
 }
 const hit=(a,b)=>a.start<b.end&&b.start<a.end
 function split(raw,es,e){
  const chars=Array.from(raw),out=[e]
  for(const a of es){
   if(!hit(e,a)){out.push(a);continue}
   if(!['TITLE','ALT_TITLE'].includes(a.label))continue
   for(let [start,end] of [[a.start,e.start],[e.end,a.end]]){
    if(start>=end)continue
    if(start===e.end)while(start<end&&/[\s_]/.test(chars[start]))start++
    else while(end>start&&/[\s_]/.test(chars[end-1]))end--
    if(start<end)out.push({...a,start,end,text:chars.slice(start,end).join(''),rule:e.rule})
   }
  }
  return out.sort((a,b)=>a.start-b.start)
 }
 function plan(raw,es,meta={}){
  let out=es.slice(),issues=[]
  const movie=/MOVIE/i.test([meta.final_work_type,meta.work_type,meta.content_type,meta.final_type,meta.release_structure,meta.final_release_structure].join(' '))||/movie|gekijou|劇場|剧场|heaven.s[ _]feel/i.test(raw)
  function add(m,label,sure){
   const text=m[0],start=Array.from(raw.slice(0,m.index)).length,e={start,end:start+Array.from(text).length,text,label,rule:'v9'}
   const overlaps=out.filter(a=>hit(a,e))
   if(overlaps.some(a=>a.label===label&&a.start===start&&a.end===e.end))return
   if(overlaps.some(a=>['GROUP','CHECKSUM','OPAQUE_ID','PART'].includes(a.label)))return
   if(overlaps.some(a=>a.label===label&&a.start<=start&&a.end>=e.end))return
   if(overlaps.some(a=>!['TITLE','ALT_TITLE'].includes(a.label)))sure=false
   if(overlaps.some(a=>a.label==='TITLE'&&a.start===start&&a.end===e.end)&&!out.some(a=>a.label==='TITLE'&&!hit(a,e)))sure=false
   issues.push([sure?1:2,(sure?'建议拆分 ':'请核对 ')+label+' · '+text])
   if(sure)out=split(raw,out,e)
  }
  for(const m of raw.matchAll(/(?<![a-z0-9])(?:S\d{1,2}(?=E\d|[^a-z0-9]|$)|Season[ ._-]*(?:\d{1,2}|[IVX]+)(?![a-z0-9])|\d{1,2}(?:st|nd|rd|th)(?:[ ._-]+Season)?(?![a-z0-9]))|第\s*[一二三四五六七八九十0-9０-９]{1,3}\s*[季期]/ig)){
   if(number(m[0])!==null)add(m,'SEASON',!(/MAJOR$/i.test(norm(raw.slice(0,m.index)))&&/^2nd/i.test(m[0]))&&!/(st|nd|rd|th)$/i.test(m[0]))
  }
  for(const m of raw.matchAll(/(?<=[ _])(?:[IVX]{1,5}|[Ⅱ-Ⅻ])(?=$|[\]】)）]|[ _.-]*(?:\[|\d{2}|- \d|\.\w{2,4}$))/gu)){
   const left=norm(raw.slice(0,m.index)),n=number(m[0])
   if(!n||n===1||n>12||/^X\d/.test(raw.slice(m.index))||movie||/(?:LUPIN|FINAL FANTASY|PART|VOL|SEASON|STAGE|CHAPTER|DISC)$/.test(left))continue
   const known=/(?:^|[^A-Z])(?:DATE A LIVE|MUSHOKU TENSEI|TEEKYUU|MAGI)$/.test(left)
   const ep=es.some(a=>a.label==='EPISODE')||/\[\d{1,3}(?:v\d)?\]/i.test(raw)
   if(ep)add(m,'SEASON',known)
  }
  // A single suffix digit and an independent two/three-digit episode.
  if(!movie)for(const m of raw.matchAll(/(?<=[ _])[2-9](?=\]?\s*\[\d{2,3}(?:v\d+)?\])/ig)){
   const left=raw.slice(0,m.index).trimEnd()
   if(/(?:devil survivor|final fantasy|lupin)$/i.test(norm(left)))continue
   if(/(?:part|vol|disc|stage|season|chapter|ver|route|no\.|episode|ep|ova|oad|sp)[ _.-]*$/i.test(left))continue
   const start=Array.from(raw.slice(0,m.index)).length
   const title=out.find(e=>e.label==='TITLE'&&e.start<start&&e.end<=start&&/^[ _]*$/.test(Array.from(raw).slice(e.end,start).join('')))
   if((!title&&!/\[[^\[\]]{3,}[ _]$/.test(raw.slice(0,m.index)))||out.some(e=>e.label==='SEASON'))continue
   const ep=out.find(e=>e.label==='EPISODE'&&e.start===start&&e.end===start+1)
   if(ep&&!out.some(a=>a.label==="GROUP"&&hit(a,ep))&&out.some(e=>e.label==='EPISODE'&&e.start>start))out=out.filter(e=>e!==ep)
   add(m,'SEASON',out.some(e=>e.label==='EPISODE'&&e.start>start))
  }
  for(const m of raw.matchAll(phrase)){
   const after=raw.slice(m.index+m[0].length),before=raw.slice(0,m.index)
   const suffix=/^(?:[ _.-]*\d{0,3})?(?:$|[\]】)）\[【(（]|\.\w{2,4}$)/.test(after)
   const standalone=/[\[【(（]$/.test(before)&&/^\d*[\]】)）]/.test(after)
   if(!suffix&&!/^(OVA|OAV|OAD|ONA|SP)$/i.test(m[0]))continue
   add(m,'SPECIAL',standalone||suffix&&!(dict.get(norm(m[0]))==='RECAP'&&(movie||/^[0-9]/.test(after)))&&!/^(?:side[ _.-]story|another[ _.-]story|special|外伝|外传)$/i.test(m[0]))
  }
  if(out.some(e=>e.label==='SEASON')&&info(out).season_number===null)issues.push([2,'季号冲突或无法标准化'])
  return {entities:out,issues,changed:issues.some(i=>i[0]===1)}
 }
 return {plan,info,split,number,special}
})()
if(typeof module!=='undefined')module.exports=Seasons
