import {videoURL,asSrt,subtitleRows} from '../src/shared/web-study'
import {checkWords,schedule,localDay} from '../src/renderer/practice'
import {dailyState,difference,modes,renderCaption,syncDailyCaptions} from '../src/shared/captions'
import {wav,reviewIndex} from '../src/renderer/study-audio'
import assert from 'node:assert/strict'
import {parseCues} from '../src/renderer/study-cues'
assert.equal(videoURL('https://youtu.be/jNQXAC9IVRw?share=123'),'https://www.youtube.com/watch?v=jNQXAC9IVRw')
assert.equal(videoURL('https://www.bilibili.com/video/BV1xx411c7mD/?p=2&foo=3'),'https://www.bilibili.com/video/BV1xx411c7mD/?p=2')
for(const bad of ['https://youtube.com.example.org/watch?v=jNQXAC9IVRw','file:///foo','https://user@youtu.be/jNQXAC9IVRw','https://localhost','--exec'])assert.throws(()=>videoURL(bad))
const en=subtitleRows('WEBVTT\n\n00:00.000 --> 00:02.000\n<c>Hello</c>\n\n00:02.000 --> 00:04.000\nHello\nworld')
const cn=subtitleRows('{"body":[{"from":0,"to":2,"content":"你好"}]}')
assert.deepEqual(parseCues(asSrt(en,cn),4),[{start:0,end:2,text:'Hello\n你好'},{start:2,end:4,text:'world'}])
console.log('PASS video link allowlist, VTT and bilingual timing')
assert.deepEqual(parseCues('1\r\n00:00:01,250 --> 00:00:04,000\r\nOne\r\n\r\n2\r\n00:00:03,000 --> 00:00:07,000\r\nTwo',5),[
  {start:1.25,end:3,text:'One'},{start:3,end:5,text:'Two'}])
assert.deepEqual(parseCues('[00:01.2][00:04]Again\n[00:02]Test',8),[
  {start:1.2,end:2,text:'Again'},{start:2,end:4,text:'Test'},{start:4,end:8,text:'Again'}])
assert.deepEqual(parseCues('bad',5),[])
assert.deepEqual(parseCues('[00:05]end',5),[])
assert.equal(reviewIndex([0,3],3),0)
assert.equal(reviewIndex([0,3],0),3)
assert.equal(wav([new Float32Array(16000)],16000).size,32044)
assert.ok(checkWords("I'm here!", "im HERE."))
assert.ok(!checkWords("now here", "nowhere"))
assert.ok(!checkWords("", ""))
let record={level:0,due:localDay()}
for(const day of [1,3,7,15,30]){
 record=schedule(record.level,true,record.due)
 assert.equal(record.due,localDay()+day)
}
assert.deepEqual(schedule(4,false,100),{level:0,due:100})
console.log('PASS graded review calendar and transcription comparison')

const bilingual='Hello!\n你好！'
for(const cue of [
  parseCues('1\n00:00:01,000 --> 00:00:03,000\n'+bilingual,4)[0],
  parseCues('[00:01]Hello!\n[00:01]你好！\n[00:03]Next',4)[0]
]){
  assert.deepEqual(cue,{start:1,end:3,text:bilingual})
  assert.equal(renderCaption(cue.text,'original'),'Hello!')
  assert.equal(renderCaption(cue.text,'translated'),'你好！')
  assert.equal(renderCaption(cue.text,'both'),bilingual)
  assert.equal(renderCaption(cue.text,'none'),'原文与译文已隐藏')
}
assert.equal(renderCaption('Hello! ｜ 你好！','both'),bilingual)
assert.equal(renderCaption('NASA | 美国 NASA','translated'),'美国 NASA')
assert.match(renderCaption('Hello','translated'),/没有中文/)
assert.match(renderCaption('你好','original'),/没有独立/)
for(const mode of ['original','translated'] as const)
  assert.match(renderCaption('Hello 你好',mode),/混排/)
assert.equal(renderCaption('Hello 你好','both'),'Hello 你好')
const flags={none:[false,false],original:[true,false],translated:[false,true],both:[true,true]}
const singleValues={none:'hideOrigTrans',original:'hide',translated:'only',both:'normal'}
for(const current of modes){
  const [orig,tr]=flags[current]
  assert.equal(dailyState({jingtingTransMode:singleValues[current]},true),current)
  assert.equal(dailyState({originMode:orig?'origin_normal':'origin_hide',transMode:tr?'normal':'hide'},false),current)
  for(const target of modes){
    const [wantOrig,wantTr]=flags[target]
    assert.equal(difference(current,target),orig!==wantOrig?'reveal':tr!==wantTr?'translation':null)
  }
}
for(const prefs of [{},{transMode:'normal'},{originMode:'origin_normal'},{originMode:'custom',transMode:'normal'},{originMode:'origin_hide',transMode:'mask'}]){
  assert.equal(dailyState(prefs,false),undefined)
  assert.equal(dailyState(prefs,true),undefined)
}
assert.equal(dailyState({jingtingTransMode:'custom',transMode:'normal'},true),undefined)
console.log('PASS bilingual cues, caption rendering, daily state and all 16 first actions')
async function checkDailySync(){
  for(const start of modes)for(const target of modes){
    let state=start
    let sent=0
    const error=await syncDailyCaptions(target,async()=>state,async key=>{
      sent++
      const [orig,tr]=flags[state]
      state=modes.find(m=>flags[m][0]===(key==='reveal'?!orig:orig) && flags[m][1]===(key==='translation'?!tr:tr))!
      return ''
    },async()=>{})
    assert.equal(error,'')
    assert.equal(state,target)
    assert.equal(sent,flags[start].filter((v,i)=>v!==flags[target][i]).length)
  }
  let sent=0
  const send=async()=>{sent++;return ''}
  assert.ok(await syncDailyCaptions('both',async()=>undefined,send))
  assert.equal(sent,0)
  assert.ok(await syncDailyCaptions('both',async()=>'none',send,async()=>{}))
  assert.equal(sent,1)
  assert.ok(await syncDailyCaptions('both',async()=>sent===1?'none':'translated',send,async()=>{}))
  assert.equal(sent,2)
  console.log('PASS verified caption transitions and stop on stale or unexpected state')
}
checkDailySync().catch(error=>{console.error(error);process.exitCode=1})
