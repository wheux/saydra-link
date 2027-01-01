import {app,net} from 'electron'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {mkdtemp,rm,readFile,writeFile,readdir,stat,rename,mkdir} from 'node:fs/promises'
import {spawn} from 'node:child_process'
import {videoURL,subtitleRows} from '../shared/web-study'

const sha='4ecf269cf8d492df9a1e5c8b52658a2b531bb18cb7739045229707fa3d8c76b6'
const valid=(b:Buffer)=>createHash('sha256').update(b).digest('hex')===sha
async function downloader(signal:AbortSignal){
 const dir=join(app.getPath('userData'),'study-tools')
 const exe=join(dir,'yt-dlp-2026.12.12.exe')
 await mkdir(dir,{recursive:true})
 if(await readFile(exe).then(valid,()=>false))return exe
 const res=await net.fetch('https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.12/yt-dlp.exe',{signal})
 if(!res.ok)throw Error()
 const bytes=Buffer.from(await res.arrayBuffer())
 if(!valid(bytes))throw Error()
 await writeFile(exe+'.part',bytes)
 await rename(exe+'.part',exe)
 return exe
}
async function canonical(raw:string,signal:AbortSignal){
 const input=raw.match(/https?:\/\/[^\s，。】]+/i)?.[0]??raw
 const u=new URL(input)
 if(u.hostname==='b23.tv' && /^\/[\w-]+$/.test(u.pathname)){
   const res=await net.fetch('https://b23.tv'+u.pathname,{method:'HEAD',redirect:'manual',signal,credentials:'omit'})
   return videoURL(res.headers.get('location')??'')
 }
 return videoURL(input)
}
export async function importVideo(raw:string,signal:AbortSignal,progress:(text:string)=>void){
 let url:string
 try{url=await canonical(raw,signal)}catch{return {error:'请复制 YouTube 或 B 站单个视频的完整链接。短链接无法解析时，请在浏览器打开后复制地址。'}}
 progress('检查导入工具，首次使用需下载约 24 MB…')
 const exe=await downloader(signal).catch(()=>null)
 if(!exe)return {error:'导入工具下载或校验失败，请检查 GitHub 连接。'}
 const cwd=await mkdtemp(join(app.getPath('temp'),'saydra-media-'))
 try{
  progress('正在读取音轨和已有字幕…')
  const args=['--ignore-config','--use-extractors','youtube,bilibili','--no-playlist','--no-cache-dir','--no-js-runtimes','--no-remote-components',
   '--no-plugin-dirs','--no-progress','--no-color','--socket-timeout','15','--retries','1','--fragment-retries','1',
   '--match-filter','!is_live & duration <= 1800','--max-filesize','64M','--no-mtime','--fixup','never',
   '-f','bestaudio[ext=m4a]/bestaudio[ext=webm]','--write-subs','--write-auto-subs','--sub-langs','en,en-US,en-orig,zh-Hans,zh-CN,zh,zh-Hant,ai-en,ai-zh',
   '--sub-format','vtt/srt/json','--ignore-errors','--print-to-file','%(title)s','title.txt','--no-simulate','-o','lesson.%(ext)s','--',url]
  signal.throwIfAborted()
  const errors=await new Promise<string>((resolve,reject)=>{
   let err=''
   const proc=spawn(exe,args,{cwd,windowsHide:true,stdio:['ignore','ignore','pipe'],signal})
   proc.stderr.on('data',b=>{err=(err+b.toString()).slice(-3000)})
   proc.once('error',reject)
   proc.once('close',()=>resolve(err))
  })
  signal.throwIfAborted()
  const files=await readdir(cwd)
  const media=files.find(f=>/^lesson\.(m4a|webm)$/.test(f))
  if(!media)return {error:/login|sign in|cookie|403/i.test(errors)?'平台要求登录或限制访问。请改用获准导出的本地音频。':'没有取得可用音轨。请检查网络，选择 30 分钟以内、音轨不超过 64 MB 的公开视频。'}
  const path=join(cwd,media)
  if((await stat(path)).size>64*1024*1024)return {error:'音轨超过 64 MB，请选择较短的片段。'}
  const captions=async(langs:string[])=>{
   for(const lang of langs){
    const name=files.find(f=>f.startsWith('lesson.'+lang+'.')&&/\.(vtt|srt|json)$/.test(f))
    if(!name)continue
    const p=join(cwd,name)
    if((await stat(p)).size>3000000)continue
    try{const rows=subtitleRows(await readFile(p,'utf8'));if(rows.length)return rows}catch{}
   }
   return []
  }
  const title=(await readFile(join(cwd,'title.txt'),'utf8').catch(()=>url)).trim().slice(0,140)
  return {title,url,media,bytes:await readFile(path),en:await captions(['en-orig','en','en-US','ai-en']),cn:await captions(['zh-Hans','zh-CN','zh','zh-Hant','ai-zh'])}
 }finally{await rm(cwd,{recursive:true,force:true,maxRetries:4}).catch(()=>{})}
}
