export function videoURL(input:string):string{
 const url=new URL(input.trim())
 const host=url.hostname.toLowerCase()
 if(!['https:','http:'].includes(url.protocol)||url.username||url.password||url.port)throw Error()
 if(['youtube.com','www.youtube.com','m.youtube.com','youtu.be','www.youtube-nocookie.com'].includes(host)){
  const id=host==='youtu.be'?url.pathname.slice(1):url.pathname==='/watch'?url.searchParams.get('v'):url.pathname.match(/^\/(?:shorts|embed|live)\/([^/]+)\/?$/)?.[1]
  if(id&&/^[A-Za-z0-9_-]{11}$/.test(id))return 'https://www.youtube.com/watch?v='+id
 }
 if(['www.bilibili.com','bilibili.com','m.bilibili.com'].includes(host)){
  const id=url.pathname.match(/^\/video\/(BV[A-Za-z0-9]{10}|av\d{1,16})\/?$/)?.[1]
  const p=url.searchParams.get('p')
  if(id)return 'https://www.bilibili.com/video/'+id+'/'+(p&&/^[1-9]\d{0,3}$/.test(p)?'?p='+p:'')
 }
 throw Error()
}
export type Segment={start:number;end:number;text:string}
export function subtitleRows(data:string):Segment[]{
 const rows:Segment[]=[]
 const add=(start:number,end:number,raw:string)=>{
   const text=raw.replace(/<[^>]*>/g,'').replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&#39;/g,"'").replace(/&quot;/g,'"').trim()
   if(text&&Number.isFinite(start)&&start>=0&&Number.isFinite(end)&&end>start)rows.push({start,end,text})
 }
 if(data.trim().startsWith('{')){
   for(const item of JSON.parse(data).body??[])if(typeof item.content==='string')add(item.from,item.to,item.content)
 }else{
   const seconds=(v:string)=>v.replace(',','.').split(':').reduce((a,b)=>a*60+Number(b),0)
   let last=''
   for(const block of data.replace(/\r/g,'').split(/\n[ \t]*\n/)){
    const m=block.match(/(?:^|\n)([\d:.,]+)\s+-->\s+([\d:.,]+)[^\n]*\n([\s\S]+)/)
    if(!m)continue
    const lines=m[3].replace(/<[^>]*>/g,'').trim().split('\n')
    if(lines.length>1&&lines[0].trim()===last)lines.shift()
    const text=lines.join(' ').trim()
    if(text===last&&rows.length&&rows[rows.length-1].end>=seconds(m[1])-.1)rows[rows.length-1].end=seconds(m[2])
    else add(seconds(m[1]),seconds(m[2]),text)
    last=lines.at(-1)?.trim()??''
   }
 }
 return rows.sort((a,b)=>a.start-b.start)
}
export function asSrt(en:Segment[],cn:Segment[]=[]){
 const stamp=(v:number)=>new Date(Math.round(v*1000)).toISOString().slice(11,23).replace('.',',')
 let j=0
 return en.map((row,i)=>{
  while(j<cn.length&&cn[j].end<=row.start)j++
  const match:string[]=[]
  for(let k=j;k<cn.length&&cn[k].start<row.end;k++){
   const overlap=Math.min(cn[k].end,row.end)-Math.max(cn[k].start,row.start)
   if(overlap>=.45*Math.min(row.end-row.start,cn[k].end-cn[k].start))match.push(cn[k].text)
  }
  return [String(i+1),stamp(row.start)+' --> '+stamp(row.end),row.text,...match].join('\n')
 }).join('\n\n')
}
