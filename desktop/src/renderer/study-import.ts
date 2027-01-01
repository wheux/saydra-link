import {asSrt,type Segment} from '../shared/web-study'
type Lesson={id:string;title:string;media:File;sub:File}
type Result={error:string}|{bytes:Uint8Array;title:string;url:string;media:string;en:Segment[];cn:Segment[]}
type Bridge={importVideo:(input:string)=>Promise<Result>;recognize:(pcm:Float32Array)=>Promise<string>;progress:(cb:(message:string)=>void)=>void;cancel:()=>void}
const api=(window as unknown as {studyLink:Bridge}).studyLink
const el=(id:string)=>document.getElementById(id)!
const button=(id:string)=>el(id) as HTMLButtonElement
const show=(s:string)=>{el('importStatus').textContent=s}
const database=new Promise<IDBDatabase>((resolve,reject)=>{
 const req=indexedDB.open('saydra-listening',2)
 req.onupgradeneeded=()=>{
   if(!req.result.objectStoreNames.contains('lessons')) req.result.createObjectStore('lessons',{keyPath:'id'})
   req.result.createObjectStore('resume')
 }
 req.onsuccess=()=>resolve(req.result)
 req.onerror=()=>reject(req.error)
})
async function db<T>(work:(store:IDBObjectStore)=>IDBRequest<T>,name='lessons'){
 const conn=await database
 return new Promise<T>((resolve,reject)=>{
   const tx=conn.transaction(name,'readwrite')
   const request=work(tx.objectStore(name))
   tx.oncomplete=()=>resolve(request.result)
   tx.onabort=()=>reject(tx.error)
 })
}
type Recent = {id:string} | {media:File;sub:File}
export async function remember(media:File,sub:File,id?:string){
 try{
   const recent:Recent=id?{id}:{media,sub}
   await db(store=>store.put(recent,'last'),'resume')
 }catch{show('本机空间不足或不可用，未能保存上次材料')}
}
export async function resume(){
 const recent=await db<Recent|undefined>(store=>store.get('last'),'resume')
 if(recent && 'id' in recent)return db<Lesson|undefined>(store=>store.get(recent.id))
 return recent
}
let stopped=false,busy=false
function check(){if(stopped)throw Error('已取消')}
async function recognize(file:File){
 if(file.size>64*1024*1024)throw Error('请使用 64 MB 以内的音频')
 const audio=new OfflineAudioContext(1,1,16000)
 const decoded=await audio.decodeAudioData(await file.arrayBuffer())
 if(decoded.duration>1801)throw Error('识别限 30 分钟内的材料')
 const pcm=decoded.getChannelData(0)
 const rows:Segment[]=[]
 const hz=16000
 for(let start=0;start<pcm.length;){
   check()
   const max=Math.min(pcm.length,start+12*hz)
   let end=max, min=Infinity
   if(max-start>3*hz){
     for(let x=start+2*hz;x<=Math.min(max-3200,pcm.length-hz);x+=800){
       let energy=0
       for(let k=x;k<x+3200;k+=8)energy+=pcm[k]*pcm[k]
       const cost=energy*(1+Math.abs(x-start-8*hz)/hz)
       if(energy<.003&&x+8000<=pcm.length){
         let quiet=true
         for(let k=x+3200;k<x+8000;k+=8)if(Math.abs(pcm[k])>.01){quiet=false;break}
         if(quiet){end=x+4000;break}
       }
       if(max<pcm.length&&cost<min){min=cost;end=x+1600}
     }
   }
   show('本机识别英文 · '+Math.floor(start*100/pcm.length)+'%')
   const clip=pcm.slice(start,end)
   if(clip.some(v=>Math.abs(v)>.01)){
    const text=(await api.recognize(clip)).trim()
    if(text)rows.push({start:start/hz,end:end/hz,text})
   }
   start=end
 }
 return rows
}
export function initImports(open:(audio:File,sub:File,id?:string)=>void){
 const field=el('webUrl') as HTMLInputElement
 const keep=el('saveLesson') as HTMLInputElement
 const picker=el('bookmarks') as HTMLSelectElement
 async function refresh(){
   const list=await db(s=>s.getAll()) as Lesson[]
   picker.replaceChildren(new Option('本机资源库 · '+list.length+' 份',''))
   for(const item of list)picker.add(new Option(item.title,item.id))
 }
 void refresh().catch(()=>show('资源库暂不可用，可取消保存后导入'))
 button('openLesson').onclick=async()=>{
  if(!picker.value||busy)return
  try{const lesson=await db(s=>s.get(picker.value)) as Lesson
   open(lesson.media,lesson.sub,lesson.id);show('已打开 · '+lesson.title)
  }catch{show('无法打开本机材料')}
 }
 button('forgetLesson').onclick=async()=>{
  if(!picker.value||busy||!confirm('从本机资源库移除此材料？保留原始文件和练习记录。'))return
  try{await db(s=>s.delete(picker.value));await refresh();show('已从资源库移除')}catch{show('移除失败')}
 }
 api.progress(message=>{if(!stopped)show(message)})
 button('cancelImport').onclick=()=>{stopped=true;api.cancel();show('正在取消…')}
 async function load(local?:File){
  if(busy)return
  if(!local&&!field.value.trim()){show('请先粘贴单个视频链接');return}
  busy=true;stopped=false
  button('fetchLesson').disabled=button('load').disabled=true
  button('cancelImport').hidden=false
  try{
    let media:File,id:string,title:string,en:Segment[]=[],cn:Segment[]=[]
    if(local){
      media=local;title=media.name;id=JSON.stringify([title,local.lastModified,local.size])
    }else{
      show('检查视频链接…')
      const result=await api.importVideo(field.value)
      check()
      if('error' in result)throw Error(result.error)
      const webm=result.media.endsWith('.webm')
      title=result.title;id=result.url;en=result.en;cn=result.cn
      media=new File([new Uint8Array(result.bytes)],title+(webm?'.webm':'.m4a'),{type:webm?'audio/webm':'audio/mp4',lastModified:0})
    }
    const generated=!en.length
    if(generated)en=await recognize(media)
    check()
    if(!en.length)throw Error('没有识别到语音，请改用配套 SRT 或 LRC 字幕')
    const sub=new File([asSrt(en,cn)],title+'.srt',{type:'text/plain',lastModified:0})
    let note=(generated?'英文由本机按停顿分段识别，可能有误':'已读取英文字幕')+(cn.length?' · 已匹配中文轨':' · 未提供中文轨')
    let savedId:string|undefined
    if(keep.checked){
     try{await db(s=>s.put({id,title,media,sub}));savedId=id;await refresh();picker.value=id;note+=' · 已保存到本机'}
     catch{note+=' · 本机保存失败，仍可练习'}
    }
    check();open(media,sub,savedId);show(note)
  }catch(err){show(stopped?'已取消':err instanceof Error?err.message:'导入失败')}
  finally{busy=false;button('fetchLesson').disabled=button('load').disabled=false;button('cancelImport').hidden=true}
 }
 button('fetchLesson').onclick=()=>void load()
 field.onkeydown=e=>{if(e.key==='Enter')void load()}
 return load
}
