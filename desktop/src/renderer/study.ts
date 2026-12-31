import {parseCues} from './study-cues'
const el=(id:string)=>document.getElementById(id)!
const track=el('track') as HTMLAudioElement
const files=el('files') as HTMLInputElement
let cues:ReturnType<typeof parseCues>=[]
let index=0, visible=false, epoch=0, frame=0, url=''
function render(){
  const cue=cues[index]
  el('study-play').textContent=track.paused?'播放':'暂停'
  el('study-reveal').textContent=visible?'隐藏原文':'显示原文'
  el('rate').textContent=track.playbackRate.toFixed(1)+'×'
  if(!cue)return
  el('count').textContent=(index+1)+' / '+cues.length+'　·　句末自动暂停'
  el('caption').textContent=visible?cue.text:'原文已隐藏'
}
function tick(){
  cancelAnimationFrame(frame)
  const cue=cues[index]
  if(!cue)return
  const pos=track.currentTime
  ;(el('progress') as HTMLProgressElement).value=(pos-cue.start)/(cue.end-cue.start)
  if(pos>=cue.end && !track.seeking){track.pause();render();return}
  if(!track.paused)frame=requestAnimationFrame(tick)
}
track.onplay=()=>{render();tick()}
track.onpause=render
track.ontimeupdate=tick
function play(){
  void track.play().catch(e=>{if(e.name!=='AbortError')el('notice').textContent='无法播放，请检查音频格式。'})
}
function choose(n:number){
  if(n<0||n>=cues.length)return
  track.pause()
  if(index!==n)visible=false
  index=n
  track.currentTime=cues[n].start
  tick();render();play()
}
el('load').onclick=()=>files.click()
files.onchange=async()=>{
  const all=Array.from(files.files??[])
  files.value=''
  const media=all.find(f=>!f.name.toLowerCase().endsWith('.lrc') && f.type.startsWith('audio/')||/\.(wav|mp3|m4a|ogg)$/i.test(f.name))
  const sub=all.find(f=>/\.(lrc|srt)$/i.test(f.name))
  if(!media||!sub||media===sub||all.length!==2||sub.size>5000000){el('notice').textContent='请选择一份音频和一份 5 MB 以内的字幕。';return}
  const current=++epoch
  track.pause(); cues=[];visible=false;index=0
  track.removeAttribute('src');track.load()
  if(url)URL.revokeObjectURL(url)
  el('caption').textContent='读取中…'
  el('count').textContent='单句精听'
  el('info').textContent=media.name+'　·　'+sub.name
  el('notice').textContent=''
  const text=await sub.text().catch(()=>'')
  if(epoch!==current)return
  track.onloadedmetadata=()=>{
    cues=parseCues(text,track.duration)
    if(!cues.length){el('caption').textContent='没有找到有效字幕时间轴';return}
    track.currentTime=cues[0].start
    render();tick()
  }
  track.onerror=()=>{el('caption').textContent='无法读取此音频'}
  url=URL.createObjectURL(media)
  track.src=url
}
const actions:Record<string,()=>void>={
  previous:()=>choose(index-1),next:()=>choose(index+1),repeat:()=>choose(index),
  play:()=>{
    const cue=cues[index]
    if(!track.paused)track.pause()
    else if(track.currentTime>=cue.end || track.currentTime<cue.start)choose(index)
    else play()
  },
  reveal:()=>{visible=!visible;render()},
  slower:()=>{track.playbackRate=Math.max(.5,track.playbackRate-.1);render()},
  faster:()=>{track.playbackRate=Math.min(2,track.playbackRate+.1);render()}
}
for(const [name,action] of Object.entries(actions)) el('study-'+name).onclick=()=>{
  if(cues.length)action()
  else el('notice').textContent='请先导入音频和字幕。'
}
