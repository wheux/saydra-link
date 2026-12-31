import assert from 'node:assert/strict'
import { applySelfCorrection as fix, cleanOralFillers, deduplicateStutter } from '../src/shared/speech-engine'
for (const [raw, wanted] of [
  ['保存到 C 盘，啊不对，D 盘', '保存到D 盘'],
  ['明天下午三点，不对，四点，说错了，五点', '明天下午五点'],
  ['第二问选A，不对，选B', '第二问选B'],
  ['安装到C盘，算了，还是安装到D盘', '安装到D盘'],
  ['我觉得这个方法不对，请换一个', '我觉得这个方法不对，请换一个'],
  ['不是A而是B，AA、11、-3.2都保留', '不是A而是B，AA、11、-3.2都保留'],
  ['周三，不对，周四', '周四']
]) assert.equal(fix(raw), wanted)
assert.equal(deduplicateStutter(cleanOralFillers('嗯，呃，我们我们需要其其他功能')), '我们需要其他功能')
console.log('Conversation correction tests passed')
