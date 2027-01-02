/** Bilibili XML positions are seconds. Keep only plain text and supported modes. */
export type Cue = {ms:number,mode:number,color:string,text:string,size:number}
export function cue(attributes:string, content:string):Cue | undefined {
  const fields = attributes.split(',')
  const [seconds,mode,size,rgb] = fields.map(Number)
  const text = content.trim().slice(0,200)
  // Drop malformed cues instead of failing the whole XML document; clamp text and
  // size so a single comment cannot make parsing or rendering unbounded.
  if (!text || fields.length < 4 || fields.slice(0,4).some(field=>!field.trim()) ||
      ![1,2,3,4,5,6].includes(mode) || !Number.isFinite(seconds) || seconds<0 ||
      !Number.isFinite(size) || !Number.isInteger(rgb) || rgb<0 || rgb>0xffffff) return
  return {ms:Math.round(seconds*1000),mode,text,color:'#'+rgb.toString(16).padStart(6,'0'),size:Math.min(36,Math.max(16,size))}
}

// Recompute from media time instead of wall time so seeks, buffering and pauses
// cannot leave old comments moving over the new picture.
export function visible(cues:Cue[], now:number) {
  // Scan back at most 80 cues and 8 seconds so per-frame work stays bounded;
  // fixed-position cues expire earlier than scrolling ones.
  let low=0, high=cues.length
  while (low<high) {
    const middle=(low+high)>>>1
    if (cues[middle].ms<=now) low=middle+1
    else high=middle
  }
  const result = []
  for (let i=low-1;i>=0 && i>=low-80;i--) {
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
  for (const element of Array.from(doc.getElementsByTagName('d'))) {
    const parsed=cue(element.getAttribute('p') || '',element.textContent || '')
    if (parsed) rows.push(parsed)
  }
  if (!rows.length) throw Error('No comments')
  return rows.sort((left,right)=>left.ms-right.ms)
}

export function draw(canvas:HTMLCanvasElement, cues:Cue[], now:number) {
  const canvasWidth=canvas.clientWidth,canvasHeight=canvas.clientHeight
  if (canvas.width!==canvasWidth || canvas.height!==canvasHeight) { canvas.width=canvasWidth; canvas.height=canvasHeight }
  const ctx=canvas.getContext('2d')!
  ctx.clearRect(0,0,canvasWidth,canvasHeight)
  ctx.lineWidth=3
  ctx.textBaseline='top'
  const lanes=Math.max(1,Math.floor(canvasHeight*0.65/42))
  const occupied=new Set<number>()
  for (const {item,index,progress,fixed} of visible(cues,now)) {
    // Mode 4 pins comments to the bottom slot; every other comment, including
    // top-fixed mode 5, is assigned a lane by index. Skip a lane already drawn
    // this frame to avoid overlap.
    const lane=item.mode===4 ? -1 : index%lanes
    if (occupied.has(lane)) continue
    occupied.add(lane)
    ctx.font='bold '+item.size+'px sans-serif'
    ctx.fillStyle=item.color
    const textWidth=ctx.measureText(item.text).width
    const x=fixed ? (canvasWidth-textWidth)/2 : canvasWidth-(canvasWidth+textWidth)*(item.mode===6 ? 1-progress : progress)
    const y=lane===-1 ? canvasHeight-48 : lane*42+6
    ctx.strokeText(item.text,x,y)
    ctx.fillText(item.text,x,y)
  }
}
