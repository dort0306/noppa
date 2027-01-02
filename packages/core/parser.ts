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
const entityLabels = 'TITLE GROUP VIDEO RESOLUTION EPISODE SUBTITLE AUDIO SPECIAL SOURCE VERSION SEASON'.split(' ')
// Each label has an outside state plus begin/inside BIO states. The order must
// match the frozen model's weight rows and the Python reference implementation.
const stateTags = ['O',...entityLabels.flatMap(name=>['B-'+name,'I-'+name])]
const stateCount = stateTags.length

/** Validate the frozen file before interpreting its two little-endian F32 tensors. */
function load() {
  const weightBytes = readFileSync(new URL('./rc1/crf.safetensors',import.meta.url))
  if (createHash('sha256').update(weightBytes).digest('hex')!=='cf621104b28efcc56ef8fb1af9dc7fd796795bfcb1cede75379f1d28bb515f80')
    throw Error('Invalid RC1 weights')
  const headerEnd = 8+Number(weightBytes.readBigUInt64LE())
  const header = JSON.parse(weightBytes.toString('utf8',8,headerEnd))
  if (JSON.stringify(JSON.parse(header.__metadata__.rc1).tags)!==JSON.stringify(stateTags)) throw Error('Invalid RC1 tags')
  function tensor(tensorName:string,rowCount:number) {
    const {dtype,shape,data_offsets:[dataStart,dataEnd]}=header[tensorName]
    if (dtype!=='F32' || shape[0]!==rowCount || shape[1]!==stateCount ||
        dataEnd-dataStart!==rowCount*stateCount*4) throw Error('Invalid tensor')
    return Float32Array.from({length:rowCount*stateCount},
      (_,elementIndex)=>weightBytes.readFloatLE(headerEnd+dataStart+4*elementIndex))
  }
  return {
    embedding:tensor('weights.emb.weight',4096),transition:tensor('weights.tr',stateCount),
    parse:require('./rc1/run.cjs') as (input:{filename:string})=>unknown,
    enrich:require('./rc1/rules.js').enrich as (rulesInput:unknown)=>Entity[],
    merge:require('./rc1/hybrid.cjs') as (rawFilename:string,ruleEntities:Entity[],modelSpans:Span[])=>Entity[],
  }
}
let cached:ReturnType<typeof load>|undefined

// Match Python's string representations, including capitalization of boolean features.
const pythonBoolean=(value:boolean)=>value?'True':'False'
function wordShape(word:string) {
  if (/^[0-9]+$/.test(word)) return 'num'+Math.min(5,word.length)
  if (!/^\p{L}+$/u.test(word)) return word
  return (/^[a-z]+$/i.test(word)?'latin':'unicode')+
    pythonBoolean(/^\p{Lu}+$/u.test(word))+pythonBoolean(/^[\p{Lu}\p{Lt}]\p{Ll}*$/u.test(word))
}

function featureIds(words:string[],wordIndex:number,bracketDepth:number) {
  const word=words[wordIndex],lowercaseWord=word.toLowerCase()
  // Feature names and their order are part of the RC1 weight contract.
  const values=[lowercaseWord,wordShape(word),Math.min(wordIndex,6),Math.min(words.length-wordIndex,6),
    Math.min(bracketDepth,6),Array.from(word).length,lowercaseWord.slice(0,2),lowercaseWord.slice(-2)]
  for (const neighborOffset of [wordIndex-2,wordIndex-1,wordIndex+1,wordIndex+2]) {
    const neighbor=words[neighborOffset]??'<edge>'
    values.push(neighbor.toLowerCase(),wordShape(neighbor))
  }
  values.push(pythonBoolean(/^[IVX]+$/.test(word)),
    pythonBoolean(/^(s|season|ova|oad|sp|special|episode|short)$/i.test(word)),
    pythonBoolean(/^[0-9]{2}$/.test(word)),pythonBoolean(wordIndex<4),
    pythonBoolean(words.slice(wordIndex+1,wordIndex+3).includes(']')),
    pythonBoolean(['[','【','('].includes(words[wordIndex-1])),
    pythonBoolean(words.slice(wordIndex+1,wordIndex+6).some(token=>/^[0-9]{2}$/.test(token))),
    pythonBoolean(/^[A-Z]{2,}$/.test(word)))
  return values.map((value,featureIndex)=>1+crc32(featureIndex+':'+value)%4095)
}

/** Viterbi with no boundary potentials. Ties choose the first state as in torch.max. */
function decode(words:string[],model:ReturnType<typeof load>) {
  const backpointers = new Uint8Array(words.length*stateCount)
  let stateScores=new Float32Array(stateCount),bracketDepth=0
  for (const [wordIndex,word] of words.entries()) {
    const nextScores=new Float32Array(stateCount)
    for (const featureRow of featureIds(words,wordIndex,bracketDepth)) {
      for (let stateIndex=0;stateIndex<stateCount;stateIndex++)
        nextScores[stateIndex]+=model.embedding[featureRow*stateCount+stateIndex]
    }
    if (['[','【','('].includes(word)) bracketDepth++
    if (wordIndex) for (let stateIndex=0;stateIndex<stateCount;stateIndex++) {
      let bestPreviousScore=-Infinity
      for (let previousState=0;previousState<stateCount;previousState++) {
        // f32 rounding at every transition mirrors the Python/torch scoring.
        const transitionScore=Math.fround(stateScores[previousState]+
          model.transition[previousState*stateCount+stateIndex])
        if (transitionScore>bestPreviousScore) {
          bestPreviousScore=transitionScore
          backpointers[wordIndex*stateCount+stateIndex]=previousState
        }
      }
      nextScores[stateIndex]+=bestPreviousScore
    }
    stateScores=nextScores
  }
  let state=stateScores.indexOf(Math.max(...stateScores))
  const statePath=new Uint8Array(words.length)
  for (let wordIndex=words.length-1;wordIndex>=0;wordIndex--) {
    statePath[wordIndex]=state
    state=backpointers[wordIndex*stateCount+state]
  }
  const spans:Span[]=[]
  let start=0
  for (const [wordIndex,word] of words.entries()) {
    const end=start+Array.from(word).length
    const tag=stateTags[statePath[wordIndex]],label=tag.slice(2),previousSpan=spans.at(-1)
    // Merge an inside tag only when it continues the same entity with no gap.
    if (tag.startsWith('I-') && previousSpan?.[2]===label && previousSpan[1]===start) previousSpan[1]=end
    else if (statePath[wordIndex]) spans.push([start,end,label])
    start=end
  }
  return spans
}

/** Return upstream code point spans and UTF-16 boundaries for the catalog. */
export function infer(rawFilename:string) {
  const model=cached??=load()
  const words=rawFilename.match(/[a-zA-Z]+|[0-9]+|./gsu)??[]
  const predictedSpans=decode(words,model)
  const prefixCodePointCount=Array.from(rawFilename.match(/^(?:\[[^\]]+\]|【[^】]+】)/u)?.[0]??'').length
  // Drop a title that lies entirely inside a bracketed prefix when the model
  // also found a title after that prefix; upstream calls this a duplicate title.
  const filteredSpans=predictedSpans.filter(([,spanEnd,entityKind])=>!(entityKind==='TITLE' &&
    spanEnd<=prefixCodePointCount && predictedSpans.some(([spanStart,,candidateKind])=>
      candidateKind==='TITLE' && spanStart>=prefixCodePointCount)))
  let spans:Span[]=model.merge(rawFilename,model.enrich(model.parse({filename:rawFilename})),filteredSpans)
    .map(entity=>[entity.start,entity.end,entity.label])
  if (rawFilename.startsWith('[') && prefixCodePointCount &&
      predictedSpans.some(([,spanEnd,entityKind])=>entityKind==='TITLE' && spanEnd<=prefixCodePointCount) &&
      spans.some(([start,end,entityKind])=>entityKind==='TITLE' && start>=prefixCodePointCount &&
        spans.some(([episodeStart,,candidateKind])=>candidateKind==='EPISODE' && episodeStart>=end)))
    spans=[[1,prefixCodePointCount-1,'GROUP'],...spans.filter(entity=>entity[0]>=prefixCodePointCount)]

  // The upstream protocol uses Unicode code points; the catalog and JavaScript
  // string offsets use UTF-16 code units. Build the mapping once per filename.
  const utf16Offsets=[0]
  for (const character of rawFilename) utf16Offsets.push(utf16Offsets.at(-1)!+character.length)
  const languagePattern=/(?<![a-z0-9])(?:(?:chs|cht|big5|gb|sc|tc|jp[n]?|chi)(?:[&＆_+](?:chs|cht|big5|gb|sc|tc|jp[n]?|chi))+|multi-subs?)(?![a-z0-9])|[简簡繁中][日繁]日?/giu
  for (const languageMatch of rawFilename.matchAll(languagePattern)) {
    const start=utf16Offsets.indexOf(languageMatch.index)
    const end=utf16Offsets.indexOf(languageMatch.index+languageMatch[0].length)
    const overlappingSpans=spans.filter(([spanStart,spanEnd])=>spanStart<end && spanEnd>start)
    // Never overwrite an entity other than a subtitle/language span. A bare
    // language token also needs a separator or bracket to bound it.
    if (overlappingSpans.some(span=>!['SUBTITLE','AUDIO_LANG'].includes(span[2]))) continue
    if (!overlappingSpans.length &&
        !/^[\]】) ._]|^内|^雙|^双|^$/.test(rawFilename.slice(utf16Offsets[end]))) continue
    spans=spans.filter(span=>!overlappingSpans.includes(span))
    spans.push([start,end,'SUBTITLE'])
  }
  return {spans:spans.sort((first,second)=>first[0]-second[0]),offsets:utf16Offsets}
}
