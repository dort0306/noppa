module.exports=function merge(raw,rules,pred){
 const out=rules.slice(),chars=Array.from(raw)
 for(const [start,end,label] of pred){
 if(out.some(e=>e.start<end&&e.end>start))continue
 const text=chars.slice(start,end).join('')
 if(!text.trim()||text!==text.trim()||/[\[\]【】]/.test(text))continue
 if(['GROUP','TITLE','EPISODE'].includes(label)&&out.some(e=>e.label===label))continue
 if(label==='TITLE'&&!/\p{L}/u.test(text))continue
 if(label==='EPISODE'&&!/^(?:ep?)?\d{1,4}(?:\.5)?$/i.test(text))continue
 if(label==='SUBTITLE'&&/^(jp|jpn|jap)$/i.test(text))continue
 if(['VIDEO','AUDIO'].includes(label)&&/^(mkv|mp4|jpn|jp)$/i.test(text))continue
 out.push({start,end,label,text,rule:'crf_v1'})
 }
 return out.sort((a,b)=>a.start-b.start)
}
