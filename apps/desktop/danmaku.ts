/** Bilibili XML positions are seconds. Keep only plain text and supported modes. */
export type Cue = {ms:number,mode:number,color:string,text:string,size:number}
export function cue(attributes:string, content:string):Cue | undefined {
  const fields = attributes.split(',')
  const [seconds,mode,size,rgb] = fields.map(Number)
  const text = content.trim().slice(0,200)
  if (!text || fields.length < 4 || fields.slice(0,4).some(x=>!x.trim()) ||
      ![1,2,3,4,5,6].includes(mode) || !Number.isFinite(seconds) || seconds<0 ||
      !Number.isFinite(size) || !Number.isInteger(rgb) || rgb<0 || rgb>0xffffff) return
  return {ms:Math.round(seconds*1000),mode,text,color:'#'+rgb.toString(16).padStart(6,'0'),size:Math.min(36,Math.max(16,size))}
}

// Recompute from media time instead of wall time so seeks, buffering and pauses
// cannot leave old comments moving over the new picture.
export function visible(cues:Cue[], now:number) {
  let lo=0, hi=cues.length
  while (lo<hi) {
    const mid=(lo+hi)>>>1
    if (cues[mid].ms<=now) lo=mid+1
    else hi=mid
  }
  const result = []
  for (let i=lo-1;i>=0 && i>=lo-80;i--) {
    const item=cues[i], age=now-item.ms
    if (age>=8000) break
    const fixed=item.mode===4 || item.mode===5
    if (fixed && age>=4000) continue
    result.push({item,index:i,progress:age/8000,fixed})
  }
  return result
}

export function parseXml(xml:string) {
  if (/<!DOCTYPE/i.test(xml)) throw Error('Unsupported XML')
  const doc=new DOMParser().parseFromString(xml,'application/xml')
  if (doc.querySelector('parsererror')) throw Error('Invalid XML')
  const rows:Cue[]=[]
  for (const d of Array.from(doc.getElementsByTagName('d'))) {
    const row=cue(d.getAttribute('p') || '',d.textContent || '')
    if (row) rows.push(row)
  }
  if (!rows.length) throw Error('No comments')
  return rows.sort((a,b)=>a.ms-b.ms)
}

export function draw(canvas:HTMLCanvasElement, cues:Cue[], now:number) {
  const w=canvas.clientWidth,h=canvas.clientHeight
  if (canvas.width!==w || canvas.height!==h) { canvas.width=w; canvas.height=h }
  const ctx=canvas.getContext('2d')!
  ctx.clearRect(0,0,w,h)
  ctx.lineWidth=3
  ctx.textBaseline='top'
  const lanes=Math.max(1,Math.floor(h*0.65/42))
  const occupied=new Set<number>()
  for (const {item,index,progress,fixed} of visible(cues,now)) {
    const lane=item.mode===4 ? -1 : index%lanes
    if (occupied.has(lane)) continue
    occupied.add(lane)
    ctx.font='bold '+item.size+'px sans-serif'
    ctx.fillStyle=item.color
    const width=ctx.measureText(item.text).width
    const x=fixed ? (w-width)/2 : w-(w+width)*(item.mode===6 ? 1-progress : progress)
    const y=lane===-1 ? h-48 : lane*42+6
    ctx.strokeText(item.text,x,y)
    ctx.fillText(item.text,x,y)
  }
}
