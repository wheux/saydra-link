import {contextBridge,ipcRenderer} from 'electron'
contextBridge.exposeInMainWorld('studyLink',{
 openHelper:()=>ipcRenderer.invoke('study:helper'),
 importVideo:(url:string)=>ipcRenderer.invoke('study:import',url),
 cancel:()=>ipcRenderer.send('study:cancel'),
 recognize:(pcm:Float32Array)=>ipcRenderer.invoke('study:recognize',pcm),
 progress:(cb:(message:string)=>void)=>{ipcRenderer.on('study:progress',(_,msg)=>cb(msg))},
 query:(read:(peek:string,check:boolean)=>Record<string,string>)=>{
   ipcRenderer.on('study:query',(_,id,peek,check)=>ipcRenderer.send('study:response',id,read(peek,check)))
 },
 tap:(on:boolean)=>ipcRenderer.invoke('study:tap',on===true),
 listen:(pcm:(data:Float32Array,rate:number)=>void,act:(action:string)=>void)=>{
  ipcRenderer.on('study:pcm',(_,samples,rate)=>pcm(samples,rate))
  ipcRenderer.on('study:action',(_,action)=>act(action))
 }
})
