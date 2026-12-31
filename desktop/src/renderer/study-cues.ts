export function parseCues(input:string,duration:number) {
  if (!Number.isFinite(duration) || duration<=0) return []
  const text=input.replace(/\r/g,'').trim()
  const cues:{start:number;end:number;text:string}[]=[]
  const seconds=(s:string)=>s.replace(',','.').split(':').reduce((n,x)=>60*n+Number(x),0)
  if (text.includes('-->')) {
    for(const block of text.split(/\n[ \t]*\n+/)){
      const m=block.match(/^(?:\d+\n)?(\d+:\d\d:\d\d[.,]\d+)\s*-->\s*(\d+:\d\d:\d\d[.,]\d+)[^\n]*\n([\s\S]+)/)
      if(m)cues.push({start:seconds(m[1]),end:seconds(m[2]),text:m[3].trim()})
    }
  } else {
    for(const line of text.split('\n')){
      const lyric=line.replace(/\[\d+:\d\d(?:\.\d+)?\]/g,'').trim()
      for(const stamp of line.matchAll(/\[(\d+:\d\d(?:\.\d+)?)\]/g))
        cues.push({start:seconds(stamp[1]),end:duration,text:lyric})
    }
  }
  const sorted=cues.filter(c=>c.text && c.start<duration && c.end>c.start).sort((a,b)=>a.start-b.start)
  // Keep bilingual LRC lines sharing a timestamp in the same cue.
  const grouped:typeof cues=[]
  for(const cue of sorted){
    const last=grouped[grouped.length-1]
    if(last && last.start===cue.start && last.end===cue.end){
      if(!last.text.split('\n').includes(cue.text))last.text+='\n'+cue.text
    }else grouped.push(cue)
  }
  return grouped.map((c,j)=>({...c,end:Math.min(duration,c.end,grouped[j+1]?.start??duration)})).filter(c=>c.end>c.start)
}
