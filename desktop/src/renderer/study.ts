import {wav,reviewIndex} from './study-audio'
import {parseCues} from './study-cues'
const el=(id:string)=>document.getElementById(id)!
const track=el('track') as HTMLAudioElement
const files=el('files') as HTMLInputElement
let cues:ReturnType<typeof parseCues>=[]
import {modes,renderCaption,type CaptionMode} from '../shared/captions'
let captions:CaptionMode='none'
let index=0, epoch=0, frame=0, url=''
function render(){
  const cue=cues[index]
  el('study-play').textContent=track.paused?'播放':'暂停'
  for(const mode of modes)el('study-'+mode).setAttribute('aria-pressed',String(captions===mode))
  el('rate').textContent=track.playbackRate.toFixed(1)+'×'
  if(!cue)return
  el('count').textContent=(index+1)+' / '+cues.length+'　·　句末自动暂停　·　重听 '+(counts[index]||0)+' 次'
  el('caption').textContent=renderCaption(cue.text,captions)
}
function tick(){
  cancelAnimationFrame(frame)
  const cue=cues[index]
  if(!cue)return
  const pos=track.currentTime
  ;(el('progress') as HTMLProgressElement).value=(pos-cue.start)/(cue.end-cue.start)
  if(pos>=cue.end && !track.seeking){track.pause();render();endCue();return}
  if(!track.paused)frame=requestAnimationFrame(tick)
}
track.onplay=()=>{render();tick()}
track.onpause=render
track.onended=endCue
track.ontimeupdate=tick
function play(){
  setupAudio()
  void track.play().catch(e=>{if(e.name!=='AbortError'){interrupt();notice('无法播放，请检查音频格式。')}})
}
function choose(n:number){
  if(n<0||n>=cues.length)return
  interrupt()
  if(index!==n){captions="none";resetTake();notice("")}
  index=n;save();update()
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
  interrupt();resetTake()
  lesson='saydra:study:'+JSON.stringify([media.name,media.lastModified,media.size,sub.name,sub.lastModified,sub.size])
  track.pause(); cues=[];captions="none";index=0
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
    restore();track.currentTime=cues[index].start
    render();tick()
  }
  track.onerror=()=>{el('caption').textContent='无法读取此音频'}
  url=URL.createObjectURL(media)
  track.src=url
}
const actions:Record<string,()=>void>={
  previous:()=>choose(index-1),next:()=>choose(index+1),repeat:()=>{counts[index]=(counts[index]||0)+1;choose(index)},
  play:()=>{
    const cue=cues[index]
    if(!track.paused)track.pause()
    else if(track.currentTime>=cue.end || track.currentTime<cue.start)choose(index)
    else play()
  },
  reveal:()=>{captions=captions==='none'?'original':'none';render()},
  ...Object.fromEntries(modes.map(mode=>[mode,()=>{captions=mode;render()}])),
  slower:()=>{track.playbackRate=Math.max(.5,track.playbackRate-.1);render()},
  faster:()=>{track.playbackRate=Math.min(2,track.playbackRate+.1);render()}
}
type Link={tap:(on:boolean)=>Promise<boolean>;listen:(pcm:(a:Float32Array,hz:number)=>void,act:(action:string)=>void)=>void}
const link=(window as unknown as {studyLink:Link}).studyLink
const take=el('take') as HTMLAudioElement
const reason=el('reason') as HTMLSelectElement
const notice=(s:string)=>{el('notice').textContent=s}
const done=el('done') as HTMLButtonElement
let lesson='', stars:Record<string,string>={}, counts:Record<string,number>={}
let task:'idle'|'echo'|'compare'|'waiting'|'recording'='idle'
let turn=0, timer=0, rate=48000, parts:Float32Array[]=[], reference:Float32Array[]=[]
let audio:AudioContext|undefined, processor:ScriptProcessorNode|undefined
let recordingUrl='', lastTime=0
function save(){
 if(!lesson)return
 try{localStorage.setItem(lesson,JSON.stringify({stars,index,counts}))}catch{notice('空间不足，无法保存本课进度')}
}
function restore(){
 try{
  const entry=JSON.parse(localStorage.getItem(lesson)||'{}')
  stars=entry.stars??{};counts=entry.counts??{}
  index=cues[entry.index]?entry.index:0
 }catch{stars={};counts={};index=0}
 update()
}
function update(){
 reason.value=stars[index]||'未分类'
 el('star').textContent=stars[index]?'取消收藏':'收藏'
 el('review').textContent='复习 · '+Object.keys(stars).length
}
function resetTake(){
 if(recordingUrl)URL.revokeObjectURL(recordingUrl)
 recordingUrl='';take.removeAttribute('src');take.load()
 parts=[];reference=[];draw()
}
function draw(){
 const canvas=el('waves') as HTMLCanvasElement, c=canvas.getContext('2d')!
 c.clearRect(0,0,canvas.width,canvas.height)
 function wave(list:Float32Array[],y:number,color:string){
   c.fillStyle=color
   const size=list.reduce((n,p)=>n+p.length,0)
   let offset=0
   for(const p of list){
     for(let i=0;i<p.length;i+=8){
       const h=Math.min(18,Math.abs(p[i])*42)
       c.fillRect((offset+i)*999/size,y-h,1,2*h)
     }
     offset+=p.length
   }
 }
 wave(reference,20,'#147e84');wave(parts,60,'#bf7630')
}
function interrupt(){
 ++turn;clearTimeout(timer)
 if(task==='recording'||task==='waiting')void link.tap(false).catch(()=>{})
 task='idle';done.disabled=true
 track.pause();take.pause()
}
function finish(){
 if(task!=='recording')return
 interrupt()
 if(!parts.length){notice('没有收到音频，请检查通用麦。');return}
 recordingUrl=URL.createObjectURL(wav(parts,rate));take.src=recordingUrl;draw()
 notice('上轨为原音，下轨为跟读。切换句子时会清除本次录音。')
}
function mine(){
 if(!recordingUrl){notice('请先使用听后跟读录制一句。');return}
 interrupt();take.currentTime=0
 void take.play().catch(()=>notice('无法播放录音'))
}
function endCue(){
 const mode=task
 if(mode==='compare'){mine();return}
 if(mode!=='echo')return
 task='waiting'
 const id=turn
 notice('准备录音…')
 timer=window.setTimeout(async()=>{
   if(id!==turn)return
   const ok=await link.tap(true).catch(()=>false)
   if(id!==turn)return
   if(!ok){interrupt();notice('请先在 iPad 开启通用麦。');return}
   task='recording';done.disabled=false;notice('正在录音 · 读完点击结束录音，最长 60 秒')
   timer=window.setTimeout(finish,60000)
 },250)
}
function paired(mode:'echo'|'compare'){
 if(mode==='compare'&&!recordingUrl){notice('请先录制跟读。');return}
 if(mode==='echo'){
   if(cues[index].end-cues[index].start>60){notice('请选择 60 秒以内的句子。');return}
   resetTake()
 }
 choose(index)
 task=mode;notice(mode==='echo'?'听原音，稍后跟读':'原音 → 我的录音')
}
function setupAudio(){
 if(!audio){
   audio=new AudioContext()
   const source=audio.createMediaElementSource(track)
   source.connect(audio.destination)
   processor=audio.createScriptProcessor(2048,1,1)
   source.connect(processor);processor.connect(audio.destination)
   processor.onaudioprocess=e=>{
     if(task==='echo'&&!track.paused&&!track.seeking&&reference.length<3200)
       reference.push(e.inputBuffer.getChannelData(0).slice())
   }
 }
 void audio.resume()
}
function exportPair(){
 if(!recordingUrl||!reference.length||!audio){notice('请先完成听后跟读。');return}
 const hz=audio.sampleRate
 const input=new Float32Array(parts.reduce((n,p)=>n+p.length,0))
 let k=0
 for(const p of parts){input.set(p,k);k+=p.length}
 const adjusted=new Float32Array(Math.round(input.length*hz/rate))
 for(let j=0;j<adjusted.length;j++)adjusted[j]=input[Math.floor(j*rate/hz)]??0
 const file=URL.createObjectURL(wav([...reference,new Float32Array(hz*2),adjusted],hz))
 const a=document.createElement('a');a.href=file;a.download='Saydra-'+(index+1)+'-AB.wav';a.click()
 setTimeout(()=>URL.revokeObjectURL(file),30000)
 const prompt='附件中先是原音，间隔两秒后是我的跟读。原音播放速度为 '+refSpeed+' 倍。原文：'+cues[index].text+
 '。请用中文说明实际听到的语音现象，区分可能的读法、真实音频证据和我的问题；听不清请标明。只指出最值得练习的 1～3 处，给出具体模仿动作，不编造分数。'
 void navigator.clipboard.writeText(prompt).then(()=>notice('已请求保存对比音频，提示词已复制。请在 Gemini 普通对话中附上 WAV 并粘贴。'),()=>notice(prompt))
}
let refSpeed=1
reason.onchange=()=>{stars[index]=reason.value;save();update()}
Object.assign(actions,{
 echo:()=>{refSpeed=track.playbackRate;paired('echo')},done:finish,mine,
 compare:()=>paired('compare'),export:exportPair,
 star:()=>{if(stars[index])delete stars[index];else stars[index]=reason.value;save();update()},
 review:()=>{
  const n=reviewIndex(Object.keys(stars).map(Number).sort((a,b)=>a-b),index)
  if(n===undefined){notice('还没有收藏的句子。');return}
  captions="none";choose(n)
 },
 clear:()=>{
  if(!confirm('清除本课的收藏、进度、重听统计和临时录音？'))return
  interrupt();resetTake();localStorage.removeItem(lesson);stars={};counts={};update();notice('本课记录已清除')
 },
 back:()=>{interrupt();track.currentTime=Math.max(cues[index].start,track.currentTime-5);play()},
 forward:()=>{interrupt();track.currentTime=Math.min(cues[index].end,track.currentTime+5);tick()}
})
function dispatch(action:string){
 if(action==='disconnect'){if(task==='recording')finish();else interrupt();notice('通用麦已断开');return}
 if(!Object.hasOwn(actions,action))return
 if(!cues.length){notice('请先导入音频和字幕。');return}
 if(task!=='idle'&&!['done','play','reveal','star',...modes].includes(action)){notice('请先结束当前练习。');return}
 if(action==='play'&&task==='recording'){finish();return}
 if(action==='play'&&task!=='idle'){interrupt();notice('练习已取消');return}
 actions[action]()
}
link.listen((a,hz)=>{
 if(task!=='recording')return
 if(parts.length && rate!==hz){finish();notice('音频采样率发生变化，请重新跟读。');return}
 rate=hz;parts.push(a)
 if(performance.now()-lastTime>500){lastTime=performance.now();draw()}
},dispatch)
for(const key of Object.keys(actions)){
 const button=document.getElementById('study-'+key)??document.getElementById(key)
 if(button)button.onclick=()=>dispatch(key)
}
window.addEventListener('pagehide',interrupt)
