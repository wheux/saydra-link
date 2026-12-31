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
// 百炼把说话时的气口当成句尾。不要跨行、改写引用或合并完整的短句。
for (const [raw, wanted] of [
  ['先看一看这个文件。然后。按里面的要求。呃，准备 iPad 端。', '先看一看这个文件，然后按里面的要求准备 iPad 端。'],
  ['嗯。先读文件。呃。然后。根据文档的说明。修改代码。', '先读文件，然后根据文档的说明修改代码。'],
  ['我想。请你。帮我。检查一下。', '我想请你帮我检查一下。'],
  ['然后。把这个文件。发给我。', '然后把这个文件发给我。'],
  ['先检查一下。然后再试。', '先检查一下，然后再试。'],
  ['我说完了。你来试试。', '我说完了。你来试试。'],
  ['好了。然后呢？没问题！', '好了。然后呢？没问题！'],
  ['先检查。然后。\n再看下一题。', '先检查。然后。\n再看下一题。'],
  ['原文是“好了。然后。继续。”', '原文是“好了。然后。继续。”'],
  ['版本 0.7.0。结果是 3.14。', '版本 0.7.0。结果是 3.14。'],
  ['请看 D:\\资料\\a.zip。然后。打开它。', '请看 D:\\资料\\a.zip，然后打开它。'],
  ['他没按要求。修改已经完成。', '他没按要求。修改已经完成。'],
  ['这里有个门把。打开灯。', '这里有个门把。打开灯。'],
  ['他说了先后。然后呢？', '他说了先后。然后呢？'],
  ['这句话的动词是按照。里面的要求。准备好了。', '这句话的动词是按照。里面的要求。准备好了。'],
  ['我知道了。按照。文档的。要求。生成表格。', '我知道了。按照文档的要求生成表格。'],
  ['根据。你的建议。', '根据你的建议。'],
  ['请按照。\n里面的要求。准备材料。', '请按照。\n里面的要求。准备材料。'],
  ['原话是“按照。里面的要求。准备。”', '原话是“按照。里面的要求。准备。”'],
  ['按照。里面的要求？准备什么？', '按照里面的要求？准备什么？'],
  ['有先后。然后。', '有先后。然后。']
]) {
  assert.equal(cleanOralFillers(raw), wanted, raw)
  assert.equal(cleanOralFillers(wanted), wanted, '重复清理不应改变结果')
  assert.equal(cleanOralFillers(raw, 'raw_spoken'), raw)
}
// 对连接词、介词、修饰语和后续动作之间的每个停顿组合进行回归。
for (const prep of ['按', '按照', '根据', '依据', '照着']) {
  for (let mask = 0; mask < 32; mask++) {
    const parts = ['然后', prep, '里面', '的', '要求', '准备 iPad 端。']
    const raw = '先看看这个文件。' + parts.map((s, i) => s + ((mask >> i) & 1 ? '。呃，' : '')).join('')
    const wanted = '先看看这个文件，' + parts.join('')
    assert.equal(cleanOralFillers(raw), wanted, raw)
    assert.equal(cleanOralFillers(raw, 'raw_spoken'), raw)
  }
}
console.log('Conversation correction tests passed (including 160 pause combinations)')
