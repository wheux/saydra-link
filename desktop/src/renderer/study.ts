import {initImports,remember,resume} from './study-import'
import {wav,reviewIndex} from './study-audio'
import {parseCues} from './study-cues'
const el=(id:string)=>document.getElementById(id)!
const track=el('track') as HTMLAudioElement
const files=el('files') as HTMLInputElement
let cues:ReturnType<typeof parseCues>=[]
import {modes,renderCaption,type CaptionMode} from '../shared/captions'
let captions:CaptionMode='none'
let index=0, epoch=0, frame=0, url=''
import {checkWords,localDay,schedule,standard,type Card,type Stage} from './practice'
const select=(id:string)=>el(id) as HTMLSelectElement
const written=el('written') as HTMLInputElement
const labels=['盲听','原文','译文','双语']
let plan=standard.map(s=>({...s}))
try{
 const saved=JSON.parse(localStorage.getItem('saydra:stages')||'null')
 if(Array.isArray(saved)&&saved.length===5&&saved.every(s=>modes.includes(s.mode)&&typeof s.speed==='number'&&s.speed>=.5&&s.speed<=2))plan=saved
}catch{}
plan.forEach((stage:Stage,i)=>{
 const item=document.createElement('label')
 item.append((i+1)+' ')
 const style=document.createElement('select')
 modes.forEach((m,j)=>style.add(new Option(labels[j],m,false,m===stage.mode)))
 const speed=document.createElement('input')
 speed.type='number';speed.min='0.5';speed.max='2';speed.step='0.05';speed.value=String(stage.speed)
 item.append(style,speed,'×');el('stages').append(item)
 style.onchange=speed.onchange=()=>{
   stage.mode=style.value as CaptionMode
   stage.speed=Math.max(.5,Math.min(2,Number(speed.value)||1));speed.value=String(stage.speed)
   try{localStorage.setItem('saydra:stages',JSON.stringify(plan))}catch{notice('保存流程失败')}
 }
})
let cycle=1, stage=-1, baseSpeed=1, a=-1, b=-1, delay=0, ended=false
let peek:CaptionMode|undefined, held:CaptionMode|undefined, expiry=0
let cards:Record<number,Card>={}
const loopCount=()=>Number(select('loops').value)
const gap=()=>Number(select('gaps').value)
const startAt=()=>a>=0 && b>a && task==='idle'?a:cues[index].start
const endAt=()=>a>=0 && b>a && task==='idle'?b:cues[index].end
function clearDelay(){clearTimeout(delay);delay=0}
function stopPlan(){
 clearDelay()
 if(stage>=0){track.playbackRate=baseSpeed;captions='none'}
 stage=-1;cycle=1
}
function resetRange(){a=-1;b=-1}
function freshCue(){
 peek=held=undefined
 written.value='';el('checked').textContent=''
}
function phase(){
 const range=a<0?'':' · A '+a.toFixed(1)+(b>a?' — B '+b.toFixed(1):' · 请设置 B')
 return (stage>=0?'渐进精听 '+(stage+1)+'/5':b>a?'区间循环':'第 '+cycle+' / '+(loopCount()||'∞')+' 遍')+range+(delay?' · 等待中':'')
}
function replay(){
 ended=false;track.currentTime=startAt()
 if(stage>=0){captions=plan[stage].mode;track.playbackRate=plan[stage].speed}
 render();play()
}
function advance(){
 if(task!=='idle')return
 if(stage<0 && b<=a && loopCount() && cycle>=loopCount()){render();return}
 if(stage===plan.length-1 && index===cues.length-1){stopPlan();render();notice('本课渐进精听完成');return}
 delay=window.setTimeout(()=>{
   delay=0
   if(stage>=0 && ++stage===plan.length){
     stage=0;index++;resetTake();freshCue();update()
   }else{
     cycle++
     counts[index]=(counts[index]||0)+1
     tally('repeats')
   }
   save();replay()
 },gap()*1000)
 render()
}
function mark(which:'a'|'b'){
 const t=Math.max(cues[index].start,Math.min(track.currentTime,cues[index].end))
 if(which==='a'){stopPlan();a=t;b=-1;notice('到结束位置时点击设 B')}
 else if(a<0 || t-a<.25){notice('请先设 A，B 需在 A 后至少 0.25 秒');return}
 else{stopPlan();b=t;notice('已开启 A–B 区间循环');replay()}
 render()
}
function pickReview(due:boolean){
 const list=reviewList().filter(n=>!due || (cards[n]?.due??0)<=localDay())
 const n=reviewIndex(list,index)
 if(n===undefined){notice(due?'今天没有待复习的句子':'当前筛选下没有收藏');return}
 captions='none';choose(n)
}
function grade(ok:boolean){
 if(!stars[index]){notice('请先收藏本句');return}
 cards[index]=schedule(cards[index]?.level??0,ok,localDay())
 save();update()
 notice(ok?'下次复习在 '+(cards[index].due-localDay())+' 天后':'已加入今天的复习')
}
function reviewList(){
 const filter=select('filter').selectedIndex
 return Object.keys(stars).map(Number).filter(n=>cues[n]&&(!filter||stars[n]===reason.options[filter-1].value)).sort((x,y)=>x-y)
}
function notebook(){
 const book=el('book');book.replaceChildren()
 const list=reviewList()
 const due=list.filter(n=>(cards[n]?.due??0)<=localDay()).length
 el('bookTitle').textContent='本课错句本 · '+list.length+' 句 · 今日到期 '+due+' 句'
 for(const n of list){
   const button=document.createElement('button')
   button.textContent='第 '+(n+1)+' 句 · '+stars[n]+' · '+((cards[n]?.due??0)<=localDay()?'待复习':(cards[n].due-localDay())+' 天后')
   button.onclick=()=>{if(task==='idle')choose(n)}
   book.append(button)
 }
}
type Totals={seconds:number;repeats:number;sentences:number}
let day=-1,totals:Totals={seconds:0,repeats:0,sentences:0}
function tally(key:keyof Totals,amount=1){
 const now=localDay()
 if(day!==now){
  day=now
  try{totals=JSON.parse(localStorage.getItem('saydra:daily:'+day)||'null')||{seconds:0,repeats:0,sentences:0}}catch{totals={seconds:0,repeats:0,sentences:0}}
 }
 totals[key]+=amount
 try{localStorage.setItem('saydra:daily:'+day,JSON.stringify(totals))}catch{}
 el('stats').textContent='今日听力 '+Math.floor(totals.seconds/60)+' 分 '+Math.floor(totals.seconds%60)+' 秒 · 听完 '+totals.sentences+' 句次 · 重听 '+totals.repeats+' 次'
}
let clock=0
function account(){
 const now=performance.now()
 if(clock>0)tally('seconds',Math.min(2,(now-clock)/1000))
 clock=!track.paused?now:0
}
function answer(){
 const text=renderCaption(cues[index].text,'original')
 return /[a-z]/i.test(text)&&!/[\u4e00-\u9fff]/.test(text)?text:''
}
function state(peekMode:string,check:boolean):Record<string,string>{
 if(!cues[index])return {status:'请在电脑选择音频和字幕'}
 const next=peekMode==='original'||peekMode==='translated'?peekMode:undefined
 clearTimeout(expiry)
 if(next!==peek){peek=next;render()}
 if(peek)expiry=window.setTimeout(()=>{peek=undefined;render()},1800)
 return {
   status:el('count').textContent+' · '+el('rate').textContent,playing:track.paused?'0':'1',
   cue:epoch+'-'+index,caption:captions==='none'&&!peek&&!held?'':el('caption').textContent!.slice(0,1200),
   modeCaption:captions,rate:String(Math.round(track.playbackRate*100)),loop:String(loopCount()||'∞'),gap:String(gap()),
   summary:phase()+' · '+el('bookTitle').textContent,stats:el('stats').textContent||'',
   note:el('notice').textContent?.slice(0,170)||'',flow:stage>=0?'1':'0',
   reason:stars[index]?'本句 · '+stars[index]:'本句未收藏',star:stars[index]?'1':'0',stars:String(Object.keys(stars).length),answer:check?answer().slice(0,1200):''
 }
}

function render(){
  const cue=cues[index]
  el('study-play').textContent=track.paused?'播放':'暂停'
  for(const mode of modes)el('study-'+mode).setAttribute('aria-pressed',String(captions===mode))
  el('rate').textContent=Number(track.playbackRate.toFixed(2))+'×'
  el('phase').textContent=phase()
  el('flow').setAttribute('aria-pressed',String(stage>=0))
  el('flow').textContent=stage>=0?'停止流程':'渐进精听'
  if(!cue)return
  el('count').textContent=(index+1)+' / '+cues.length+'　·　'+(stage>=0?'渐进精听':b>a?'区间循环':loopCount()===1?'句末自动暂停':'单句循环')+'　·　重听 '+(counts[index]||0)+' 次'
  el('caption').textContent=renderCaption(cue.text,held??peek??captions)
}
function tick(){
  cancelAnimationFrame(frame)
  const cue=cues[index]
  if(!cue)return
  const pos=track.currentTime
  ;(el('progress') as HTMLInputElement).valueAsNumber=(pos-cue.start)/(cue.end-cue.start)
  if(pos>=endAt() && !track.seeking && !track.paused){track.pause();render();endCue();return}
  if(!track.paused)frame=requestAnimationFrame(tick)
}
el('progress').oninput=()=>{
 const cue=cues[index]
 if(!cue||task!=='idle')return
 stopPlan()
 if(b>a)resetRange()
 track.pause()
 track.currentTime=cue.start+(cue.end-cue.start)*(el('progress') as HTMLInputElement).valueAsNumber
 render()
}
track.onplay=()=>{render();tick()}
track.onpause=render
track.onended=endCue
track.ontimeupdate=tick
function play(){
  ended=false
  setupAudio()
  void track.play().catch(e=>{if(e.name!=='AbortError'){interrupt();notice('无法播放，请检查音频格式。')}})
}
function choose(n:number){
  if(n<0||n>=cues.length)return
  interrupt()
  if(index!==n){resetRange();freshCue();resetTake();notice("")}
  index=n;save();update()
  track.currentTime=startAt()
  tick();render();play()
}
const loadAudio=initImports(openLesson)
el('load').onclick=()=>files.click()
el('helper').onclick=async()=>{
  const api=window as unknown as {studyLink:{openHelper:()=>Promise<string>}}
  try{notice(await api.studyLink.openHelper())}
  catch{notice('下载助手启动失败，请检查桌面快捷方式')}
}
window.addEventListener('dragover',event=>{
  if(!event.dataTransfer?.types.includes('Files'))return
  event.preventDefault()
  document.body.classList.add('dropping')
})
window.addEventListener('dragleave',event=>{
  if(!event.relatedTarget)document.body.classList.remove('dropping')
})
window.addEventListener('drop',event=>{
  document.body.classList.remove('dropping')
  if(!event.dataTransfer?.types.includes('Files'))return
  event.preventDefault()
  void importFiles(Array.from(event.dataTransfer.files))
})
files.onchange=()=>{
  const all=Array.from(files.files??[])
  files.value=''
  void importFiles(all)
}
async function importFiles(all:File[]){
  if((el('load') as HTMLButtonElement).disabled){notice('请等待当前导入完成');return}
  const media=all.find(f=>!f.name.toLowerCase().endsWith('.lrc') && f.type.startsWith('audio/')||/\.(wav|mp3|m4a|ogg)$/i.test(f.name))
  const sub=all.find(f=>/\.(lrc|srt)$/i.test(f.name))
  if(media&&!sub&&all.length===1){await loadAudio(media);return}
  if(!media||!sub||media===sub||all.length!==2||sub.size>5000000){el('notice').textContent='请选择一份音频和一份 5 MB 以内的字幕。';return}
  await openLesson(media,sub)
}
void resume().then(last=>{
  if(last && epoch===0) return openLesson(last.media,last.sub,undefined,true)
}).catch(()=>notice('上次材料无法恢复，请重新选择'))
async function openLesson(media:File,sub:File,id?:string,resuming=false){
  const current=++epoch
  interrupt();resetTake();freshCue();resetRange();cards={};select('filter').selectedIndex=0;el('book').replaceChildren()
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
    if(!resuming) void remember(media,sub,id)
    restore();track.currentTime=cues[index].start
    render();tick()
  }
  track.onerror=()=>{el('caption').textContent='无法读取此音频'}
  url=URL.createObjectURL(media)
  track.src=url
}
const actions:Record<string,()=>void>={
  previous:()=>choose(index-1),next:()=>choose(index+1),repeat:()=>{tally("repeats");counts[index]=(counts[index]||0)+1;choose(index)},
  play:()=>{
    if(delay || stage>=0){interrupt();notice("已停止流程");render()}
    else if(!track.paused)track.pause()
    else if(track.currentTime>=endAt() || track.currentTime<startAt())choose(index)
    else play()
  },
  reveal:()=>{captions=captions==='none'?'original':'none';render()},
  ...Object.fromEntries(modes.map(mode=>[mode,()=>{captions=mode;render()}])),
  slower:()=>{track.playbackRate=Math.max(.5,track.playbackRate-.1);render()},
  faster:()=>{track.playbackRate=Math.min(2,track.playbackRate+.1);render()}
}
type Link={query:(read:typeof state)=>void;tap:(on:boolean)=>Promise<boolean>;listen:(pcm:(a:Float32Array,hz:number)=>void,act:(action:string)=>void)=>void}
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
 try{localStorage.setItem(lesson,JSON.stringify({stars,index,counts,cards}))}catch{notice('空间不足，无法保存本课进度')}
}
function restore(){
 try{
  const entry=JSON.parse(localStorage.getItem(lesson)||'{}')
  cards=entry.cards??{};stars=entry.stars??{};counts=entry.counts??{}
  index=cues[entry.index]?entry.index:0
 }catch{stars={};counts={};index=0}
 update()
}
function update(){
 notebook()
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
 stopPlan();ended=true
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
 if(ended||!cues[index])return
 ended=true
 if(b<0)tally('sentences')
 if(task==='idle'){advance();return}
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
 resetRange();choose(index)
 if(mode==='echo')refSpeed=track.playbackRate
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
 echo:()=>paired('echo'),done:finish,mine,
 compare:()=>paired('compare'),export:exportPair,
 star:()=>{if(stars[index]){delete stars[index];delete cards[index]}else stars[index]=reason.value;save();update()},
 review:()=>pickReview(false),
 clear:()=>{
  if(!confirm('清除本课的收藏、进度、重听统计和临时录音？'))return
  interrupt();resetTake();localStorage.removeItem(lesson);stars={};counts={};cards={};update();notice('本课记录已清除')
 },
 back:()=>{interrupt();resetRange();track.currentTime=Math.max(cues[index].start,track.currentTime-5);play()},
 forward:()=>{const resume=!track.paused;interrupt();resetRange();track.currentTime=Math.min(cues[index].end,track.currentTime+5);tick();if(resume&&track.currentTime<cues[index].end)play()}
})
for(const option of Array.from(reason.options))select('filter').add(new Option(option.text))
select('filter').onchange=notebook
select('loops').onchange=()=>{stopPlan();resetRange();render()}
select('gaps').onchange=render
for(const n of [0,1,2,3,5]){
 actions['loop.'+n]=()=>{select('loops').value=String(n);stopPlan();resetRange();render()}
 actions['gap.'+n]=()=>{select('gaps').value=String(n);render()}
}
for(const n of [75,100,125,150])actions['rate.'+n]=()=>{track.playbackRate=n/100;render()}
for(let n=0;n<=reason.options.length;n++){
 actions['filter.'+n]=()=>{select('filter').selectedIndex=n;notebook()}
 if(n<reason.options.length)actions['reason.'+n]=()=>{stars[index]=reason.options[n].value;save();update();notice('已收藏 · '+stars[index])}
}
Object.assign(actions,{
 markA:()=>mark('a'),markB:()=>mark('b'),unmark:()=>{stopPlan();resetRange();render();notice('已清除区间')},
 flow:()=>{
  if(stage>=0){interrupt();notice('已停止流程');render();return}
  interrupt();resetRange();baseSpeed=track.playbackRate;stage=0;notice('五轮精听 · 再点一次停止');replay()
 },
 known:()=>grade(true),again:()=>grade(false),due:()=>pickReview(true),
 check:()=>{const ref=answer();el('checked').textContent=!ref?'本句没有可核对的独立英文字幕':checkWords(written.value,ref)?'正确 · '+ref:'对照原文 · '+ref},
 retry:()=>{freshCue();captions='none';choose(index)}
})
for(const [id,mode] of [['holdEn','original'],['holdCn','translated']] as const){
 const btn=el(id)
 btn.onpointerdown=e=>{btn.setPointerCapture(e.pointerId);held=mode;render()}
 btn.onlostpointercapture=btn.onpointercancel=btn.onpointerup=()=>{held=undefined;render()}
}
window.addEventListener('blur',()=>{held=undefined;render()})
track.addEventListener('playing',()=>{clock=performance.now()})
track.addEventListener('pause',account)
track.addEventListener('waiting',()=>{account();clock=0})
setInterval(()=>{if(clock)account()},1000)
tally('seconds',0)
link.query(state)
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
window.addEventListener('pagehide',()=>{account();interrupt()})
