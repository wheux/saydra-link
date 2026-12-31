export function wav(parts:Float32Array[],rate:number){
 const length=parts.reduce((s,v)=>s+v.length,0)
 const data=new ArrayBuffer(44+2*length), view=new DataView(data)
 function text(at:number,value:string){for(let i=0;i<value.length;i++)view.setUint8(at+i,value.charCodeAt(i))}
 text(0,'RIFF');view.setUint32(4,36+length*2,true);text(8,'WAVEfmt ')
 view.setUint32(16,16,true);view.setUint16(20,1,true);view.setUint16(22,1,true)
 view.setUint32(24,rate,true);view.setUint32(28,rate*2,true);view.setUint16(32,2,true)
 view.setUint16(34,16,true);text(36,'data');view.setUint32(40,length*2,true)
 let offset=44
 for(const part of parts)for(const v of part){
   view.setInt16(offset,Math.round(Math.max(-1,Math.min(v,1))*32767),true);offset+=2
 }
 return new Blob([data],{type:'audio/wav'})
}
export function reviewIndex(items:number[],index:number){return items.find(n=>n>index)??items[0]}
