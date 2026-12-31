import {contextBridge,ipcRenderer} from 'electron'
contextBridge.exposeInMainWorld('studyLink',{
 tap:(on:boolean)=>ipcRenderer.invoke('study:tap',on===true),
 listen:(pcm:(data:Float32Array,rate:number)=>void,act:(action:string)=>void)=>{
  ipcRenderer.on('study:pcm',(_,samples,rate)=>pcm(samples,rate))
  ipcRenderer.on('study:action',(_,action)=>act(action))
 }
})
