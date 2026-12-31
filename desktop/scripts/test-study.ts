import {wav,reviewIndex} from '../src/renderer/study-audio'
import assert from 'node:assert/strict'
import {parseCues} from '../src/renderer/study-cues'
assert.deepEqual(parseCues('1\r\n00:00:01,250 --> 00:00:04,000\r\nOne\r\n\r\n2\r\n00:00:03,000 --> 00:00:07,000\r\nTwo',5),[
  {start:1.25,end:3,text:'One'},{start:3,end:5,text:'Two'}])
assert.deepEqual(parseCues('[00:01.2][00:04]Again\n[00:02]Test',8),[
  {start:1.2,end:2,text:'Again'},{start:2,end:4,text:'Test'},{start:4,end:8,text:'Again'}])
assert.deepEqual(parseCues('bad',5),[])
assert.deepEqual(parseCues('[00:05]end',5),[])
assert.equal(reviewIndex([0,3],3),0)
assert.equal(reviewIndex([0,3],0),3)
assert.equal(wav([new Float32Array(16000)],16000).size,32044)
console.log('PASS SRT/LRC timing, repeats, overlaps and invalid input')
