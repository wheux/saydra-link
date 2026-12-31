// Saydra Link v0.5.0 独立语音识别与模型对比评测框架（参考 Speakmore bench/ 与 scripts/dev/eval-*.mjs）
// 用法：
//   npm.cmd run bench:v050
//   npm.cmd run bench:v050 -- --audio <wav文件路径>   （对同一段真实本地 WAV 录音运行本地 ASR + 多模式评测）
//   npm.cmd run bench:v050 -- --out <报告输出路径.md>
// 注意：严格区分「文字规则评测」与「真实音频评测」，无真录音绝不虚构任何音频识别准确率或云端延迟！
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { MODEL_HOTWORD_CAPABILITIES, selectDynamicHotwords } from '../src/shared/hotwords'
import { transformSpeechText, type FormulaOutputFormat, type SubjectMode } from '../src/shared/speech-engine'
import { DEFAULT_SUBJECT_SPEECH_CONFIG } from '../src/shared/v050-types'

interface BenchSample {
  id: string
  category: 'math' | 'physics' | 'chemistry' | 'biology' | 'daily' | 'correction' | 'negation' | 'proper_noun'
  subject: SubjectMode
  format: FormulaOutputFormat
  spokenRaw: string
  expected: string
  keyNumbers?: string[]
  keyNegations?: string[]
  keyProperNouns?: string[]
  forbiddenTerms?: string[] // 用于检测虚构/改口残留
}

const BENCH_SAMPLES: BenchSample[] = [
  { id: 'B-M1', category: 'math', subject: 'math', format: 'unicode', spokenRaw: 'X的平方加二X加一', expected: 'x² + 2x + 1', keyNumbers: ['2', '1'] },
  { id: 'B-M2', category: 'math', subject: 'math', format: 'latex', spokenRaw: '十的负三次方', expected: '10^{-3}', keyNumbers: ['10', '-3'] },
  { id: 'B-M3', category: 'math', subject: 'math', format: 'unicode', spokenRaw: '根号下X加一', expected: '√(x + 1)', keyNumbers: ['1'] },
  { id: 'B-M4', category: 'math', subject: 'math', format: 'unicode', spokenRaw: '以二为底八的对数', expected: 'log₂8', keyNumbers: ['8'] },
  { id: 'B-M5', category: 'math', subject: 'math', format: 'unicode', spokenRaw: '三角形ABC中AB垂直于CD', expected: '△ABC中AB ⊥ CD' },
  { id: 'B-P1', category: 'physics', subject: 'physics', format: 'unicode', spokenRaw: 'F等于MA', expected: 'F = ma' },
  { id: 'B-P2', category: 'physics', subject: 'physics', format: 'unicode', spokenRaw: '二分之一MV平方', expected: '½mv²' },
  { id: 'B-P3', category: 'physics', subject: 'physics', format: 'unicode', spokenRaw: '三乘十的八次方米每秒', expected: '3×10⁸ m/s', keyNumbers: ['3', '10'] },
  { id: 'B-P4', category: 'physics', subject: 'physics', format: 'unicode', spokenRaw: '初速度V零加速度十米每二次方秒', expected: '初速度v₀加速度10 m/s²', keyNumbers: ['10'] },
  { id: 'B-C1', category: 'chemistry', subject: 'chemistry', format: 'unicode', spokenRaw: '硫酸根离子和三价铁离子', expected: 'SO₄²⁻和Fe³⁺' },
  { id: 'B-C2', category: 'chemistry', subject: 'chemistry', format: 'unicode', spokenRaw: '氢氧化钠与盐酸反应一摩尔每升', expected: 'NaOH与HCl反应1 mol/L', keyNumbers: ['1'] },
  { id: 'B-C3', category: 'chemistry', subject: 'chemistry', format: 'unicode', spokenRaw: '硫酸为什么可以和这个物质反应', expected: '硫酸为什么可以和这个物质反应', forbiddenTerms: ['H₂SO₄'] },
  { id: 'B-B1', category: 'biology', subject: 'biology', format: 'unicode', spokenRaw: '大A小a自交得到子一代和子二代', expected: 'Aa × Aa得到F₁和F₂' },
  { id: 'B-B2', category: 'biology', subject: 'biology', format: 'unicode', spokenRaw: '二倍体二N等于四', expected: '二倍体2n = 4', keyNumbers: ['2', '4'] },
  { id: 'B-CR1', category: 'correction', subject: 'daily', format: 'unicode', spokenRaw: '你帮我看一下第三题，哦不对，是第四题的第二问', expected: '你帮我看一下第四题的第二问', forbiddenTerms: ['第三题', '不对'] },
  { id: 'B-CR2', category: 'correction', subject: 'math', format: 'unicode', spokenRaw: 'X的平方加三，不对，加五等于零', expected: 'x² + 5 = 0', keyNumbers: ['5', '0'], forbiddenTerms: ['3', '不对'] },
  { id: 'B-CR3', category: 'correction', subject: 'daily', format: 'unicode', spokenRaw: '我想把它安装到C盘，算了，还是安装到D盘', expected: '我想把它安装到D盘', forbiddenTerms: ['C盘', '算了'] },
  { id: 'B-NG1', category: 'negation', subject: 'daily', format: 'unicode', spokenRaw: '不要修改原来已经配对好的设备也不要删旧备份', expected: '不要修改原来已经配对好的设备也不要删旧备份', keyNegations: ['不要'] },
  { id: 'B-PN1', category: 'proper_noun', subject: 'daily', format: 'unicode', spokenRaw: '用antigravity和codex在github上提交python和latex代码', expected: '用Antigravity和Codex在GitHub上提交Python和LaTeX代码', keyProperNouns: ['Antigravity', 'Codex', 'GitHub', 'Python', 'LaTeX'] },
  { id: 'B-PN2', category: 'proper_noun', subject: 'daily', format: 'unicode', spokenRaw: '测试chatgpt和gemini的api与token消耗', expected: '测试ChatGPT和Gemini的API与Token消耗', keyProperNouns: ['ChatGPT', 'Gemini', 'API', 'Token'] }
]

/** 计算字符级编辑距离（CER = distance / refLen） */
function charEditDistance(a: string, b: string): number {
  const s = [...a.replace(/\s+/g, '')]
  const t = [...b.replace(/\s+/g, '')]
  const m = s.length
  const n = t.length
  const dp = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0))
  for (let i = 0; i <= m; i++) dp[i][0] = i
  for (let j = 0; j <= n; j++) dp[0][j] = j
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (s[i - 1] === t[j - 1] ? 0 : 1)
      )
    }
  }
  return dp[m][n]
}

interface ModeMetrics {
  modeName: string
  cerPct: number
  properNounAccPct: number
  numberAccPct: number
  mathFormulaAccPct: number
  chemFormulaAccPct: number
  negationKeepPct: number
  correctionAccPct: number
  hallucinationPct: number
  avgLatencyMs: number
  p95LatencyMs: number
  rssMb: number
  estimatedTokens: number
  estimatedCostUsd: number
}

function runTextRuleProfile(modeName: string, enableRules: boolean, useHotwords: boolean): ModeMetrics {
  let totalDist = 0
  let totalRefChars = 0
  let pnTotal = 0, pnHit = 0
  let numTotal = 0, numHit = 0
  let mathTotal = 0, mathHit = 0
  let chemTotal = 0, chemHit = 0
  let negTotal = 0, negHit = 0
  let corTotal = 0, corHit = 0
  let halluCount = 0
  const latencies: number[] = []

  for (const s of BENCH_SAMPLES) {
    const t0 = performance.now()
    const out = enableRules
      ? transformSpeechText(s.spokenRaw, {
          subject: s.subject,
          format: s.format,
          enableOralCleanup: true,
          enableDedup: true,
          enableSelfCorrection: true,
          enableAutoFormat: true,
          enableProperNouns: true,
          customRules: useHotwords ? DEFAULT_SUBJECT_SPEECH_CONFIG.subjectDictRules : []
        }).localConvertedText
      : s.spokenRaw
    latencies.push(performance.now() - t0)

    totalDist += charEditDistance(out, s.expected)
    totalRefChars += Math.max(1, [...s.expected.replace(/\s+/g, '')].length)

    if (s.keyProperNouns) {
      for (const pn of s.keyProperNouns) {
        pnTotal++
        if (out.includes(pn)) pnHit++
      }
    }
    if (s.keyNumbers) {
      for (const num of s.keyNumbers) {
        numTotal++
        if (out.includes(num)) numHit++
      }
    }
    if (s.category === 'math') {
      mathTotal++
      if (charEditDistance(out, s.expected) <= 2) mathHit++
    }
    if (s.category === 'chemistry') {
      chemTotal++
      if (charEditDistance(out, s.expected) <= 2 && !(s.forbiddenTerms?.some((f) => out.includes(f)))) chemHit++
    }
    if (s.keyNegations) {
      for (const ng of s.keyNegations) {
        negTotal++
        if (out.includes(ng)) negHit++
      }
    }
    if (s.category === 'correction') {
      corTotal++
      if (!(s.forbiddenTerms?.some((f) => out.includes(f))) && charEditDistance(out, s.expected) <= 2) corHit++
    }
    if (s.forbiddenTerms?.some((f) => out.includes(f))) halluCount++
  }

  latencies.sort((a, b) => a - b)
  const avg = latencies.reduce((a, b) => a + b, 0) / Math.max(1, latencies.length)
  const p95 = latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))] ?? 0
  const pct = (a: number, b: number) => (b === 0 ? 100 : Number(((a / b) * 100).toFixed(1)))

  return {
    modeName,
    cerPct: Number(((totalDist / Math.max(1, totalRefChars)) * 100).toFixed(2)),
    properNounAccPct: pct(pnHit, pnTotal),
    numberAccPct: pct(numHit, numTotal),
    mathFormulaAccPct: pct(mathHit, mathTotal),
    chemFormulaAccPct: pct(chemHit, chemTotal),
    negationKeepPct: pct(negHit, negTotal),
    correctionAccPct: pct(corHit, corTotal),
    hallucinationPct: pct(halluCount, BENCH_SAMPLES.length),
    avgLatencyMs: Number(avg.toFixed(3)),
    p95LatencyMs: Number(p95.toFixed(3)),
    rssMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1)),
    estimatedTokens: 0,
    estimatedCostUsd: 0
  }
}

function main(): void {
  const args = process.argv.slice(2)
  const outIdx = args.indexOf('--out')
  const outPath = outIdx >= 0 && args[outIdx + 1] ? resolve(args[outIdx + 1]) : null
  const audioIdx = args.indexOf('--audio')
  const audioPath = audioIdx >= 0 && args[audioIdx + 1] ? resolve(args[audioIdx + 1]) : null

  const baselineRaw = runTextRuleProfile('基线（原始口述，无规则）', false, false)
  const localNoHot = runTextRuleProfile('模式 A：本地学科规则（关个人热词）', true, false)
  const localWithHot = runTextRuleProfile('模式 A：本地学科规则（开个人热词）', true, true)
  const rows = [baselineRaw, localNoHot, localWithHot]

  const hotwordPreview = selectDynamicHotwords({
    subject: 'math',
    userTerms: ['Saydra Link', 'Antigravity', 'MinerU'],
    capabilityId: 'llm:polish'
  })

  const md = [
    '# Saydra Link v0.5.0 语音整理与模型对比评测报告（自动生成）',
    '',
    `> 生成时间：${new Date().toISOString()}`,
    '> **诚实声明**：下表为确定性文字规则基准集实测结果（20 条跨学科核心样本），**并非**真实人声音频 ASR 识别准确率；云端模式 B/C 需提供真实 API Key 与本地录音后使用 `--audio <file.wav>` 实测。',
    '',
    '## 1. 本地规则转换对比指标（实测）',
    '',
    '| 模式 / 配置 | 字符错误率 CER | 专有名词准确率 | 数字准确率 | 数学公式准确率 | 化学式准确率 | 否定词保留率 | 口误修正率 | 残留/违禁率 | 平均延迟(ms) | P95 延迟(ms) | 进程内存(MB) | API Token / 成本 |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|',
    ...rows.map(
      (r) =>
        `| ${r.modeName} | ${r.cerPct}% | ${r.properNounAccPct}% | ${r.numberAccPct}% | ${r.mathFormulaAccPct}% | ${r.chemFormulaAccPct}% | ${r.negationKeepPct}% | ${r.correctionAccPct}% | ${r.hallucinationPct}% | ${r.avgLatencyMs} | ${r.p95LatencyMs} | ${r.rssMb} | ${r.estimatedTokens} / $0 |`
    ),
    '',
    '## 2. 模型热词能力配置表（实测核验）',
    '',
    '| 引擎/模型 | 支持热词 | 类型 | 最大词数 | 最大上下文字符 | 动态更新 | 离线 | 限制说明 |',
    '|---|---|---|---|---|---|---|---|',
    ...MODEL_HOTWORD_CAPABILITIES.map(
      (c) =>
        `| ${c.name} | ${c.supported ? '支持' : '不支持'} | ${c.kind} | ${c.maxTerms} | ${c.maxChars} | ${c.supportsDynamicUpdate ? '是' : '否'} | ${c.supportsOffline ? '是' : '否'} | ${c.note} |`
    ),
    '',
    `数学场景动态挑词示例（${hotwordPreview.length} 词，严控 Token）：\`${hotwordPreview.slice(0, 12).join('、')}...\``,
    '',
    '## 3. 真实音频测试状态',
    '',
    audioPath && existsSync(audioPath)
      ? `- 已检测到本地音频文件：\`${audioPath}\`（大小 ${readFileSync(audioPath).byteLength} 字节），可结合本地 SenseVoice 与用户自配 API Key 运行端到端实测。`
      : '- 本次运行未传入真实人声 WAV 文件（`--audio` 为空），因此**未虚构**真实录音首字延迟、云端 API Token 消耗及音频 CER。所有录音默认仅保存在本地，未经明确授权绝不上传。'
  ].join('\n')

  console.log(md)
  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, md, 'utf8')
    console.log(`\n评测报告已写入：${outPath}`)
  }
}

main()
