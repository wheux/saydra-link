export const modes=['none','original','translated','both'] as const
export type CaptionMode=typeof modes[number]
export function isMode(value:string):value is CaptionMode{
  return modes.some(mode=>mode===value)
}
export function renderCaption(text:string,mode:CaptionMode){
  if(mode==='none') return '原文与译文已隐藏'
  const lines=text.split(/[\r\n|｜]/).map(line=>line.trim()).filter(Boolean)
  if(mode==='both')return lines.join('\n')
  const hasHan=(line:string)=>/\p{Script=Han}/u.test(line)
  const hasLatin=(line:string)=>/\p{Script=Latin}/u.test(line)
  const english=lines.filter(line=>!hasHan(line) && hasLatin(line))
  const chinese=lines.filter(hasHan)
  // A separate English line lets the translation retain names such as NASA.
  if(!english.length && chinese.some(hasLatin)){
    return '中英混排，请用换行或 | 分隔原文和译文，或选择“双语”查看全文'
  }
  if(mode==='translated')return chinese.join('\n')||'本句没有中文字幕'
  return english.join('\n')||'本句没有独立的英文字幕'
}
type Prefs={originMode?:string;transMode?:string;jingtingTransMode?:string}
export function dailyState(p:Prefs,single:boolean):CaptionMode|undefined{
  if(single){
    switch(p.jingtingTransMode){
      case 'hideOrigTrans':return 'none'
      case 'only':return 'translated'
      case 'hide':return 'original'
      case 'normal':return 'both'
      default:return undefined
    }
  }
  const {originMode,transMode}=p
  if(originMode!=='origin_normal' && originMode!=='origin_hide')return
  if(transMode!=='normal' && transMode!=='hide')return
  return modes[(originMode==='origin_hide'?0:1)+(transMode==='hide'?0:2)]
}
// Bit 0 represents original visibility, bit 1 translation visibility.
export function difference(current:CaptionMode,target:CaptionMode){
  const mask=modes.indexOf(current)^modes.indexOf(target)
  return mask&1?'reveal':mask&2?'translation':null
}

type Toggle='reveal'|'translation'
export async function syncDailyCaptions(
  target:CaptionMode,
  read:()=>Promise<CaptionMode|undefined>,
  send:(key:Toggle)=>Promise<string>,
  wait:()=>Promise<void>=()=>new Promise(resolve=>setTimeout(resolve,75))
):Promise<string>{
  let current=await read()
  if(!current)return '无法确认字幕设置，请核对阅读或单句精听模式，退出点读或遮盖后再试'
  for(let step=0;step<2 && current!==target;step++){
    const key=difference(current,target)
    if(!key)break
    const expected:CaptionMode=modes[modes.indexOf(current)^(key==='reveal'?1:2)]
    const error=await send(key)
    if(error)return error
    for(let i=0;i<12;i++){
      await wait()
      const observed=await read()
      if(observed===expected){current=observed;break}
      if(observed!==current)return '字幕状态发生意外变化，已停止，请核对当前页面'
    }
    if(current!==expected)return '未确认字幕切换，已停止，请检查当前页面和快捷键'
  }
  return current===target?'':'无法确认字幕显示结果'
}
