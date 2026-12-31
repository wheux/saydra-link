// 学科语音输入与智能口语整理引擎（Windows 核心实现，无 Electron 依赖，可直接自动化测试）
// 涵盖：
// 1. 6 大学科模式：日常(daily) / 数学(math) / 物理(physics) / 化学(chemistry) / 生物(biology) / 智能识别(auto)
// 2. 3 种输出格式：普通 Unicode(unicode) / LaTeX(latex) / Markdown 数学公式(markdown)
// 3. Typeless/Speakmore 风格本地智能清理：口语清理、语义去重（保护公式）、口误修正（区分为主动改口 vs 正常否定）、
//    智能断句与编号列表排版、专有名词纠错、可选语音快捷指令、个人学科词典规则与冲突检测。
import rulesData from '../../../shared-rules/subject-rules.json'

export type SubjectMode = 'daily' | 'math' | 'physics' | 'chemistry' | 'biology' | 'auto'
export type FormulaOutputFormat = 'unicode' | 'latex' | 'markdown'
export type SpeechProcessMode = 'raw' | 'local_rules' | 'hybrid_ai' | 'ai_polish'
export type VoicePipelineMode = 'local_only' | 'hybrid' | 'multimodal_direct'
export type PersonalStyle =
  | 'raw_spoken'
  | 'light_clean'
  | 'natural'
  | 'concise'
  | 'formal'
  | 'study_question'
  | 'coding_task'

export interface SubjectDictRule {
  id: string
  from: string
  to: string
  subjects: SubjectMode[] // 空数组表示全部学科生效；包含 'daily' 则日常也生效
  caseSensitive: boolean
  enabled: boolean
  priority: number // 数值越大越先匹配
}

export interface SpeechEngineOptions {
  subject: SubjectMode
  format: FormulaOutputFormat
  style?: PersonalStyle
  enableOralCleanup?: boolean
  enableDedup?: boolean
  enableSelfCorrection?: boolean
  enableAutoFormat?: boolean
  enableProperNouns?: boolean
  enableVoiceCommands?: boolean
  customRules?: SubjectDictRule[]
}

export interface VoiceCommandAction {
  type:
    | 'newline'
    | 'new_paragraph'
    | 'delete_last_sentence'
    | 'undo_last_edit'
    | 'insert_comma'
    | 'insert_quotes'
    | 'start_list'
    | 'switch_subject'
    | 'switch_raw'
  subject?: SubjectMode
}

export interface SpeechTransformResult {
  rawText: string
  cleanedText: string
  localConvertedText: string
  finalText: string
  detectedSubject: Exclude<SubjectMode, 'auto'>
  format: FormulaOutputFormat
  appliedRules: string[]
  command?: VoiceCommandAction
}

// ---------- 上下标与中文数字解析 ----------

const SUPERSCRIPT_MAP: Record<string, string> = {
  '0': '⁰',
  '1': '¹',
  '2': '²',
  '3': '³',
  '4': '⁴',
  '5': '⁵',
  '6': '⁶',
  '7': '⁷',
  '8': '⁸',
  '9': '⁹',
  '+': '⁺',
  '-': '⁻',
  '(': '⁽',
  ')': '⁾',
  '/': 'ᐟ',
  n: 'ⁿ',
  i: 'ⁱ',
  x: 'ˣ',
  y: 'ʸ',
  m: 'ᵐ',
  k: 'ᵏ',
  a: 'ᵃ',
  b: 'ᵇ',
  t: 'ᵗ'
}

const SUBSCRIPT_MAP: Record<string, string> = {
  '0': '₀',
  '1': '₁',
  '2': '₂',
  '3': '₃',
  '4': '₄',
  '5': '₅',
  '6': '₆',
  '7': '₇',
  '8': '₈',
  '9': '₉',
  '+': '₊',
  '-': '₋',
  n: 'ₙ',
  i: 'ᵢ',
  j: 'ⱼ',
  k: 'ₖ',
  m: 'ₘ',
  a: 'ₐ',
  e: 'ₑ',
  o: 'ₒ',
  x: 'ₓ',
  t: 'ₜ',
  p: 'ₚ',
  v: 'ᵥ',
  s: 'ₛ',
  h: 'ₕ',
  r: 'ᵣ'
}

const UNICODE_FRACTIONS: Record<string, string> = {
  '1/2': '½',
  '1/3': '⅓',
  '2/3': '⅔',
  '1/4': '¼',
  '3/4': '¾',
  '1/5': '⅕',
  '2/5': '⅖',
  '3/5': '⅗',
  '4/5': '⅘',
  '1/6': '⅙',
  '5/6': '⅚',
  '1/8': '⅛',
  '3/8': '⅜',
  '5/8': '⅝',
  '7/8': '⅞'
}

export function toUnicodeSuperscript(expr: string): string {
  const mapped = [...expr].map((c) => SUPERSCRIPT_MAP[c] ?? null)
  if (mapped.every((x) => x !== null)) return mapped.join('')
  return `^(${expr})`
}

export function toUnicodeSubscript(expr: string): string {
  const mapped = [...expr].map((c) => SUBSCRIPT_MAP[c] ?? null)
  if (mapped.every((x) => x !== null)) return mapped.join('')
  return `_${expr}`
}

const CN_DIGIT: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9
}

/**
 * 将中文数字（含负号、小数点、十/百/千/万）解析为阿拉伯数字字符串。
 */
export function parseChineseNumber(raw: string): string | null {
  const s = raw.trim()
  if (!s) return null
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return s

  let neg = false
  let body = s
  if (body.startsWith('负')) {
    neg = true
    body = body.slice(1)
  } else if (body.startsWith('-')) {
    neg = true
    body = body.slice(1)
  }
  if (!body) return null

  const parts = body.split('点')
  if (parts.length > 2) return null

  const intVal = parseChineseInt(parts[0])
  if (intVal === null) return null

  let decPart = ''
  if (parts.length === 2) {
    if (!parts[1]) return null
    for (const ch of parts[1]) {
      if (/\d/.test(ch)) decPart += ch
      else if (ch in CN_DIGIT) decPart += String(CN_DIGIT[ch])
      else return null
    }
  }
  return `${neg ? '-' : ''}${intVal}${decPart ? `.${decPart}` : ''}`
}

function parseChineseInt(s: string): number | null {
  if (!s) return null
  if (/^\d+$/.test(s)) return Number(s)
  // 纯逐位数字（如“二零二六”）
  if ([...s].every((ch) => ch in CN_DIGIT)) {
    return Number([...s].map((ch) => CN_DIGIT[ch]).join(''))
  }
  let total = 0
  let section = 0
  let num = 0
  for (const ch of s) {
    if (ch in CN_DIGIT) {
      num = CN_DIGIT[ch]
    } else if (ch === '十') {
      section += (num === 0 && section === 0 ? 1 : num) * 10
      num = 0
    } else if (ch === '百') {
      if (num === 0) return null
      section += num * 100
      num = 0
    } else if (ch === '千') {
      if (num === 0) return null
      section += num * 1000
      num = 0
    } else if (ch === '万') {
      section = (section + num || 1) * 10000
      total += section
      section = 0
      num = 0
    } else {
      return null
    }
  }
  return total + section + num
}

// ---------- 1. 智能学科检测（auto 模式） ----------

const SUBJECT_SIGNALS: Record<Exclude<SubjectMode, 'daily' | 'auto'>, RegExp[]> = {
  biology: [
    /\b(?:DNA|RNA|mRNA|tRNA|rRNA|ATP|ADP|NADPH)\b/i,
    /大\s*[A-Z]\s*小\s*[a-z]|基因型|表现型|显性基因|隐性基因|自交|杂交|测交|子一代|子二代|染色体|二倍体|光合作用|细胞呼吸|有丝分裂|减数分裂|双螺旋/
  ],
  chemistry: [
    /硫酸根|碳酸根|硝酸根|氢氧根|铵根|三价铁|亚铁离子|高锰酸钾|过氧化氢|氢氧化钠|氢氧化钙|碳酸氢钠|氯化钠|二氧化碳气体|可逆反应|摩尔每升|化学方程式|离子方程式|沉淀|化合价|羟基|羧基|醛基|氨基/
  ],
  physics: [
    /牛顿|加速度|初速度|末速度|米每秒|米每二次方秒|欧姆|微法|焦耳|瓦特|安培|伏特|特斯拉|洛伦兹力|安培力|万有引力|机械能|动量|冲量|向心力|电场|磁场|德尔塔\s*[tTxX]|二分之一\s*m\s*v|F\s*等于\s*m\s*a/i
  ],
  math: [
    /的平方|的立方|的三次方|的[负正一二三四五六七八九十\d]+次方|根号下|根号|大于等于|小于等于|不等于|以.+为底.+的对数|函数\s*[fFgG]|三角形\s*[A-Z]{3}|垂直于|平行于|绝对值|阿尔法|贝塔|西塔|下标|排列|组合|求和|求导|导数|向量|集合|属于|并集|交集|空集|分之/
  ]
}

export function detectSubjectMode(text: string): Exclude<SubjectMode, 'auto'> {
  const scores: Record<Exclude<SubjectMode, 'daily' | 'auto'>, number> = {
    math: 0,
    physics: 0,
    chemistry: 0,
    biology: 0
  }
  for (const [subj, patterns] of Object.entries(SUBJECT_SIGNALS) as Array<
    [Exclude<SubjectMode, 'daily' | 'auto'>, RegExp[]]
  >) {
    for (const re of patterns) {
      const m = text.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))
      if (m) scores[subj] += m.length
    }
  }
  // 生物/化学/物理专有词特征更强，同分时优先于通用数学
  const order: Array<Exclude<SubjectMode, 'daily' | 'auto'>> = ['biology', 'chemistry', 'physics', 'math']
  let best: Exclude<SubjectMode, 'daily' | 'auto'> | null = null
  let bestScore = 0
  for (const s of order) {
    if (scores[s] > bestScore) {
      bestScore = scores[s]
      best = s
    }
  }
  return best ?? 'daily'
}

// ---------- 2. 语音快捷指令检测（独立开启，严防日常口述误执行） ----------

export function detectVoiceCommand(raw: string): VoiceCommandAction | null {
  const clean = raw.trim().replace(/[。！？，,.!?]+$/g, '').trim()
  switch (clean) {
    case '换行':
      return { type: 'newline' }
    case '另起一段':
    case '换段':
      return { type: 'new_paragraph' }
    case '删除上一句':
      return { type: 'delete_last_sentence' }
    case '撤销上一次修改':
    case '撤销修改':
      return { type: 'undo_last_edit' }
    case '加逗号':
      return { type: 'insert_comma' }
    case '加引号':
      return { type: 'insert_quotes' }
    case '开始列表':
      return { type: 'start_list' }
    case '切换数学模式':
      return { type: 'switch_subject', subject: 'math' }
    case '切换物理模式':
      return { type: 'switch_subject', subject: 'physics' }
    case '切换化学模式':
      return { type: 'switch_subject', subject: 'chemistry' }
    case '切换生物模式':
      return { type: 'switch_subject', subject: 'biology' }
    case '切换日常模式':
      return { type: 'switch_subject', subject: 'daily' }
    case '切换智能识别模式':
      return { type: 'switch_subject', subject: 'auto' }
    case '切换原文模式':
      return { type: 'switch_raw' }
    default:
      return null
  }
}

// ---------- 3. Typeless 风格口语清理、语义去重、口误修正与智能排版 ----------

// 一个介词短语可能被多次拆开。先连接介词和修饰语，再处理中心词与后续动作。
// 捕获并原样保留左侧边界，不能把前一个完整句子的句号也删掉。
const instructionPhrase = new RegExp([
  String.raw`(^|[，,。！？!?；;：:\r\n]|然后|接着|接下来|再|先|请|帮我|需要|你|我们)`,
  String.raw`((?:按照?|根据|依据|照着)(?:。[ \t]*)?`,
  String.raw`[^。！？!?，,；;：:\r\n]{0,20}(?:(?:。[ \t]*)?的(?:。[ \t]*)?)?`,
  String.raw`(?:要求|说明|步骤|提示|方法|规则|格式|方案|标准|文档|指示|条件|规范|流程|计划|建议)`,
  String.raw`(?:。[ \t]*(?=再|来|去|帮|给|请|做|写|准备|生成|制作|修改|调整|整理|处理|实现|开发|完成|执行|安装|配置|检查|更新|输出|回答|计算|分析|解答|设计|创建|编写|继续|把|将|进行))?)`
].join(''), 'gu')

// 百炼等识别器会把一次气口写成句号。只连接有明确语法线索的片段，
// 不根据句子长短删标点，也不跨换行、问句、引用和代码重新断句。
function repairSpeechPauses(text: string): string {
  if (!text.includes('。')) return text
  const protectedParts = /(\x60{3}[\s\S]*?\x60{3}|\x60[^\x60\n]*\x60|“[^”]*”|「[^」]*」|"[^"\n]*")/gu
  return text.split(protectedParts).map((part, i) => {
    if (i % 2 || !part.includes('。')) return part
    return part
      // 「先做 A。然后做 B」和单独成句的连接词，前面改用逗号。
      .replace(/((?:^|[，,。！？!?；;：:\r\n]|请|我|你|们|再|就)先[^。！？!?；;\r\n]{1,36})。[ \t]*(?=(?:然后|接着)[ \t]*[\p{L}\d](?![？?]))/gu, '$1，')
      .replace(/([\p{L}\d)）])。[ \t]*(?=(?:然后|接着|接下来|但是|所以|并且|而且)。[ \t]*[\p{L}\d])/gu, '$1，')
      .replace(/(^|[，,。！？!?；;：:\r\n])[ \t]*(然后|接着|接下来|但是|所以|并且|而且)。[ \t]*(?=[\p{L}\d])/gu, '$1$2')
      // 悬空的请求、介词短语后面还有动作。限制短语长度，避免吞掉句末标点。
      .replace(/(^|[，,。！？!?；;：:\r\n])((?:(?:我想|我希望|我需要|请你|帮我|麻烦你)。[ \t]*)+)(?=[\p{L}\d])/gu,
        (_, boundary, request) => boundary + request.replace(/。[ \t]*/g, ''))
      .replace(instructionPhrase, (_, boundary, phrase) => boundary + phrase.replace(/。[ \t]*/g, ''))
      .replace(/((?:^|[，,。！？!?；;：:\r\n]|然后|接着|接下来|再|先|请|帮我|需要|你|我们)把[^。！？!?，,；;\r\n]{1,20})。[ \t]*(?=(?:发给|发送|改成|放到|放在|保存|打开|关掉|删除|复制|粘贴|移到|传到|整理|翻译|转换|分享|导入|导出))/gu, '$1')
  }).join('')
}

/**
 * 智能口语清理：删掉无意义填充词与停顿词，保留用户原本口语词（如咱们、啥、呀）与正常语义。
 */
export function cleanOralFillers(text: string, style: PersonalStyle = 'natural', formatPauses = true): string {
  if (style === 'raw_spoken') return text
  // PR #1 · 连续犹豫音和 ASR 明确标注的气口。保留「额外」「那个点」等实词。
  let out = text.replace(/(?:【(?:呼吸声|吸气声|喘气声)】|\[(?:呼吸声|吸气声|喘气声|breath(?:ing)?|inhale)\])/gi, '')
  if (/^嗯+[。！!]?$/u.test(out.trim())) return out
  // 只在停顿处去除语气词，保留术语「嗯哼」「呃逆」「啊哈」。
  out = out.replace(/(?:[嗯呃]+)(?![哼逆])(?=[，,。！？!?、…\s]|$)/gu, '')
  out = out.replace(/(^|[，,。！？!?、…\n \t])(?:[嗯呃](?![哼逆])|[啊额](?=[，,。！？!?、…\s]|$)|(?:那个|就是说|然后呢)(?=[，,、…\s]))/gu, '$1')
  out = out.replace(/([，,])\s*(?:就是|那个|就是说|然后呢|对吧)\s*(?=[，,])/g, '')
  if (out !== text) {
    out = out.replace(/^[。…，,、 \t]+/u, '')
      .replace(/[，,、… \t]+(?=[。！？，,!?])/gu, '')
      .replace(/([。！？!?])[。，,、… \t]+/gu, '$1')
      .replace(/[,，、… \t]+$/u, '')
  }
  out = out.replace(/我想那个[，,\s]*(?:就是)?/g, '我想')
  out = out.replace(/就是我想(?:那个)?[，,\s]*(?:就是)?/g, '我想')
  out = out.replace(/([想问看说做写改把])\s*那个[，,\s]+(?:就是)?/g, '$1')
  out = out.replace(/^[，,、\s]+/, '')
  out = out.replace(/[，,]{2,}/g, '，')
  return formatPauses ? repairSpeechPauses(out.trim()) : out.trim()
}

/**
 * 智能语义去重：清理口吃与短语连续重复，同时保护数学公式数字、字母和强调叠词（如看看、试试、11、AA）。
 */
export function deduplicateStutter(text: string): string {
  let out = text
  // 保护已知合法重叠词与基因型（如 AA、aa、BB、11、22、天天、慢慢、看看）
  // 1. 逗号/空格分隔的短语重复：「看一下，看一下」「这个，这个」「那个，那个」「要做的，要做的」
  out = out.replace(/([\u4e00-\u9fff]{2,6})[，,\s]+\1/g, '$1')
  // 2. 连读两遍的 2-4 字口语短语（不含数字与公式运算符）：「要做的要做的」「不要不要」「看一下看一下」
  out = out.replace(/(不要|这个|那个|就是|应该|可以|帮我|看一下|要做的)\s*\1/g, '$1')
  // 3. 明确的代词/虚词单字结巴：「我我觉得」「就就先」「是是那个」「把把」「在在」
  out = out.replace(/其其他/g, '其他').replace(/(需要|我们|能不能|想要|然后)\1/g, '$1')
  out = out.replace(/(我|就|把|让|给|是)\1(?=[\u4e00-\u9fff])/g, (full, ch, idx, src) => {
    // 保留「是是非非」「的的确确」「现在在」「我我们」仅清理明确口吃
    const next = src.slice(idx + 2, idx + 4)
    if (ch === '是' && next.startsWith('非')) return full
    return ch
  })
  return out
}

/**
 * 智能口误修正：识别说话中明确的主动改口，只保留用户最后确认的意思。
 * 严格区分主动改口与正常否定/推理（例如「因为不对所以选B」「不是A而是B」「如果不等于0」绝不误改）。
 */
export function applySelfCorrection(text: string): string {
  let out = text

  // 只有明确的同类槽位才替换，保留前面的动作、时间范围以及后面的条件。
  const cue = String.raw`[，,、 ]+(?:啊|哦|噢|嗯|呃)?(?:不对|说错了|我刚才说错了|改成|算了)[，,、 ]*(?:应该是|还是|是|改成)?\s*`
  const slots = [
    String.raw`(?:安装到|保存到|放到|发送到|切换到)?\s*[A-Za-z]\s*盘`,
    String.raw`[一二三四五六七八九十两\d]{1,3}点(?:半|[一二三四五六七八九十两\d]+分)?`,
    String.raw`选[项]?\s*[A-D]`,
    String.raw`(?:周|星期)[一二三四五六日天]`
  ]
  for (const slot of slots) {
    const rule = new RegExp('(' + slot + ')' + cue + '(' + slot + ')', 'gu')
    for (let pass = 0; pass < 6; pass++) {
      const next = out.replace(rule, (_, before: string, after: string) => {
        const verb = before.match(/^(安装到|保存到|放到|发送到|切换到)/)?.[0]
        return verb && /^[A-Za-z]/.test(after.trim()) ? verb + after.trim() : after.trim()
      })
      if (next === out) break
      out = next
    }
  }
  out = out.replace(/(选项?\s*)[A-D][，, ]+(?:啊|哦)?(?:不对|说错了|改成)[，, ]*(?:应该是|是)?([A-D])(?![A-Za-z0-9])/g, '$1$2')

  // 模式 1：题号 / 序数改口：「第三题，哦不对，是第四题」→「第四题」
  out = out.replace(
    /(第[一二三四五六七八九十\d]+[题问步项条个])[，,\s]*(?:哦|噢|嗯|呃)?(?:不对|不是|讲错了|说错了)[，,\s]*(?:应该是|是|改成)?\s*(第[一二三四五六七八九十\d]+[题问步项条个])/g,
    '$2'
  )

  // 模式 2：加/减/乘/除/数值改口：「加三，不对，加五」→「加五」，「三点，不对，四点」→「四点」
  out = out.replace(
    /([加减乘除到为成选改])\s*([负一二三四五六七八九十百千万点两\d]+(?:[盘点个次项题问米秒元块%]|次方)?)[，,\s]*(?:哦|噢|嗯)?(?:不对|不是|说错了|算了)[，,\s]*(?:还是|应该是|改成|是)?\s*([加减乘除到为成选改]?\s*[负一二三四五六七八九十百千万点两\d]+(?:[盘点个次项题问米秒元块%]|次方)?)/g,
    (_m, op, _oldVal, nextExpr) => {
      const cleanedNext = nextExpr.trim()
      if (/^[加减乘除到为成选改]/.test(cleanedNext)) return cleanedNext
      return `${op}${cleanedNext}`
    }
  )

  // 模式 4：时间/星期改口：「明天，不对，后天」「周三，不对，周四」
  out = out.replace(
    /(今天|明天|后天|昨天|周[一二三四五六日天]|星期[一二三四五六日天]|上午|下午|晚上)[，,\s]*(?:哦|噢)?(?:不对|不是|说错了)[，,\s]*(?:应该是|是)?\s*(今天|明天|后天|昨天|周[一二三四五六日天]|星期[一二三四五六日天]|上午|下午|晚上)/g,
    '$2'
  )

  return out
}

/**
 * 专有名词纠错（ChatGPT、Codex、GitHub、Antigravity、LaTeX 等），保留路径/网址/代码原样。
 */
export function normalizeProperNouns(text: string): string {
  let out = text
  for (const item of rulesData.properNouns) {
    for (const alias of item.from) {
      const isAscii = /^[\x00-\x7F]+$/.test(alias)
      const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const re = isAscii ? new RegExp(`(?<![A-Za-z0-9_./-])${escaped}(?![A-Za-z0-9_./-])`, 'gi') : new RegExp(escaped, 'gi')
      out = out.replace(re, item.to)
    }
  }
  return out
}

/**
 * 智能断句与编号列表排版：
 * - 识别「第一个是…第二个是…第三个是…」自动排成「引出句：\n\n1. ...\n2. ...\n3. ...」
 * - 识别典型中文疑问句自动补「？」
 * - 中英文与阿拉伯数字之间适当留白（不破坏文件路径、URL 与公式紧凑写法）
 */
export function applyAutoFormatting(text: string, subject: Exclude<SubjectMode, 'auto'>): string {
  let out = text.trim()
  if (!out) return out

  // 1. 识别口述多项要求：「我有三个要求第一个是A第二个是B第三个是C」
  const listRe =
    /^(.*?)(?:第一个(?:是|为)?|第一[点条项步]?[：:，,\s]*(?:是)?)(.+?)(?:第二个(?:是|为)?|第二[点条项步]?[：:，,\s]*(?:是)?)(.+?)(?:(?:第三个(?:是|为)?|第三[点条项步]?[：:，,\s]*(?:是)?)(.+?))?(?:(?:第四个(?:是|为)?|第四[点条项步]?[：:，,\s]*(?:是)?)(.+?))?$/
  const m = listRe.exec(out)
  if (m) {
    const lead = m[1].trim().replace(/[，,：:。]+$/, '')
    const items = [m[2], m[3], m[4], m[5]]
      .filter((x): x is string => Boolean(x && x.trim()))
      .map((x) => {
        const s = x.trim().replace(/^[：:，,]+/, '').replace(/[，,。；;]+$/, '')
        return /[。！？?!]$/.test(s) ? s : `${s}。`
      })
    if (items.length >= 2) {
      const numbered = items.map((it, idx) => `${idx + 1}. ${it}`).join('\n')
      out = lead ? `${lead}：\n\n${numbered}` : numbered
    }
  }

  // 2. 自动识别问句补问号（仅对纯中文句子、非纯公式且末尾无标点时）
  if (subject === 'daily' && !/[。！？?!：:.;\n]$/.test(out)) {
    if (/(?:吗|呢|怎么[做办样]|为什么|是不是|能不能|可以吗|对不对|行不行|哪里|多少)$/.test(out) || /^(?:请问|谁知道)/.test(out) || /(?:几点|什么时间|哪个|哪里)/.test(out)) {
      out += '？'
    }
  }

  // 3. 中英文合理空格（避开 URL、Windows 路径、紧凑驱动器盘符如 D盘 与公式）
  if (subject === 'daily') {
    const protectedTokens: string[] = []
    out = out.replace(/https?:\/\/\S+|[A-Za-z]:\\[^\s]+/g, (m) => {
      const idx = protectedTokens.push(m) - 1
      return `\uE100${idx}\uE101`
    })
    out = out.replace(/([\u4e00-\u9fff])([A-Za-z][A-Za-z0-9]+)/g, '$1 $2')
    out = out.replace(/([A-Za-z]{2,})([\u4e00-\u9fff])/g, '$1 $2')
    out = out.replace(/\uE100(\d+)\uE101/g, (_m, i) => protectedTokens[Number(i)] ?? '')
  }
  return out
}

// ---------- 4. 学科结构化转换器 ----------

interface FormulaSpan {
  unicode: string
  latex: string
}

const TOKEN_OPEN = '\uE000'
const TOKEN_CLOSE = '\uE001'

function makePlaceholder(spans: FormulaSpan[], unicode: string, latex: string): string {
  const idx = spans.length
  spans.push({ unicode, latex })
  return `${TOKEN_OPEN}${idx}${TOKEN_CLOSE}`
}

const NUM_CN_CLASS = '[负零〇一二三四五六七八九十百千万点两\\d]+'
const VAR_RE = '[A-Za-z]'

/**
 * 数学表达式结构化转换：处理指数、根式、分数、对数、三角、向量、几何、希腊字母、上下标、不等式等。
 */
function transformMath(text: string, spans: FormulaSpan[], isMathContext: boolean): string {
  let out = text

  // 1. 对数：「以二为底八的对数」→ log₂8 / \log_{2}8
  out = out.replace(
    new RegExp(`以\\s*(${NUM_CN_CLASS}|${VAR_RE})\\s*为底\\s*(${NUM_CN_CLASS}|${VAR_RE})\\s*的对数`, 'g'),
    (_m, rawBase, rawArg) => {
      const b = parseChineseNumber(rawBase) ?? rawBase
      const a = parseChineseNumber(rawArg) ?? rawArg
      return makePlaceholder(spans, `log${toUnicodeSubscript(b)}${a}`, `\\log_{${b}}${a}`)
    }
  )

  // 2. 根号下复合表达式：「根号下 X 加一」「根号下 x 平方减一」
  out = out.replace(/根号下\s*([A-Za-z0-9一二三四五六七八九十百千万两\s的平方立方次方加减乘除+-]+?)(?=[，,。！？?!；;]|等于|大于|小于|不等于|$)/g, (_m, innerRaw) => {
    const inner = convertSimpleInlineMath(innerRaw.trim())
    return makePlaceholder(spans, `√(${inner.unicode})`, `\\sqrt{${inner.latex}}`)
  })

  // 3. 多次根式与简单根号：「三次根号八」→ ∛8、「四次根号」→ ∜、「根号二」→ √2
  out = out.replace(
    new RegExp(`(${NUM_CN_CLASS})\\s*次根号(?:下)?\\s*(${NUM_CN_CLASS}|${VAR_RE})`, 'g'),
    (_m, rawN, rawVal) => {
      const n = parseChineseNumber(rawN) ?? rawN
      const v = parseChineseNumber(rawVal) ?? rawVal.toLowerCase()
      const uniRoot = n === '3' ? `∛${v}` : n === '4' ? `∜${v}` : `${toUnicodeSuperscript(n)}√${v}`
      return makePlaceholder(spans, uniRoot, `\\sqrt[${n}]{${v}}`)
    }
  )
  out = out.replace(new RegExp(`根号\\s*(${NUM_CN_CLASS}|${VAR_RE})`, 'g'), (_m, rawVal) => {
    const v = parseChineseNumber(rawVal) ?? rawVal.toLowerCase()
    return makePlaceholder(spans, `√${v}`, `\\sqrt{${v}}`)
  })

  // 4. 函数与导数：「函数 F 括号 X」→ f(x)、「X 的导数」→ x'
  out = out.replace(/函数\s*([fFgGhH])\s*(?:括号|（|\()\s*([A-Za-z])\s*(?:）|\))?/g, (_m, fn, arg) => {
    const u = `${fn.toLowerCase()}(${arg.toLowerCase()})`
    return makePlaceholder(spans, u, u)
  })
  out = out.replace(/([fFgG])\s*一撇\s*([A-Za-z])|([fFgGxXyY])\s*的导数/g, (_m, f1, x1, f2) => {
    if (f1 && x1) {
      const u = `${f1.toLowerCase()}'(${x1.toLowerCase()})`
      return makePlaceholder(spans, u, u)
    }
    const base = (f2 || 'f').toLowerCase()
    const u = base === 'x' || base === 'y' ? `${base}'` : `${base}'(x)`
    return makePlaceholder(spans, u, u)
  })

  // 5. 几何与推理符号：「三角形 ABC」「角 ABC」「九十度」「因为...所以...」「AB 垂直于 CD」「AB 平行于 CD」
  out = out.replace(/三角形\s*([A-Za-z]{3})/g, (_m, pts) => {
    const p = pts.toUpperCase()
    return makePlaceholder(spans, `△${p}`, `\\triangle ${p}`)
  })
  out = out.replace(/(?<![三四五六多])角\s*([A-Za-z]{1,3})/g, (_m, pts) => {
    const p = pts.toUpperCase()
    return makePlaceholder(spans, `∠${p}`, `\\angle ${p}`)
  })
  out = out.replace(new RegExp(`(${NUM_CN_CLASS})\\s*度(?![\u4e00-\u9fff])`, 'g'), (_m, rawN) => {
    const n = parseChineseNumber(rawN)
    return n !== null ? makePlaceholder(spans, `${n}°`, `${n}^{\\circ}`) : _m
  })
  if (isMathContext && out.includes('因为') && out.includes('所以')) {
    out = out.replace(/因为/g, () => makePlaceholder(spans, '∵ ', '\\because '))
    out = out.replace(/所以/g, () => makePlaceholder(spans, '，∴ ', ', \\therefore '))
  }
  out = out.replace(/([A-Za-z]{2})\s*垂直于?\s*([A-Za-z]{2})/g, (_m, a, b) => {
    const A = a.toUpperCase()
    const B = b.toUpperCase()
    return makePlaceholder(spans, `${A} ⊥ ${B}`, `${A} \\perp ${B}`)
  })
  out = out.replace(/([A-Za-z]{2})\s*平行于?\s*([A-Za-z]{2})/g, (_m, a, b) => {
    const A = a.toUpperCase()
    const B = b.toUpperCase()
    return makePlaceholder(spans, `${A} ∥ ${B}`, `${A} \\parallel ${B}`)
  })
  out = out.replace(/向量\s*([A-Za-z]{1,2})/g, (_m, v) => {
    const name = v.length === 2 ? v.toUpperCase() : v.toLowerCase()
    return makePlaceholder(spans, `${name}⃗`, `\\vec{${name}}`)
  })

  // 6. 绝对值：「X 的绝对值」或「绝对值 X」→ |x|
  out = out.replace(/([A-Za-z]|-?\d+)\s*的绝对值|绝对值\s*([A-Za-z]|-?\d+)/g, (_m, v1, v2) => {
    const v = v1 || v2
    const norm = /^[A-Z]$/.test(v) ? v.toLowerCase() : v
    return makePlaceholder(spans, `|${norm}|`, `|${norm}|`)
  })

  // 7. 排列组合：「C N M」「A 五二」
  out = out.replace(
    new RegExp(`组合数?\\s*([Cc])\\s*(${NUM_CN_CLASS}|n)\\s*(${NUM_CN_CLASS}|m|k|r)`, 'g'),
    (_m, _c, rawN, rawM) => {
      const n = parseChineseNumber(rawN) ?? rawN
      const m = parseChineseNumber(rawM) ?? rawM
      return makePlaceholder(spans, `C${toUnicodeSubscript(n)}${toUnicodeSuperscript(m)}`, `C_{${n}}^{${m}}`)
    }
  )
  out = out.replace(
    new RegExp(`排列数?\\s*([Aa])\\s*(${NUM_CN_CLASS}|n)\\s*(${NUM_CN_CLASS}|m|k|r)`, 'g'),
    (_m, _a, rawN, rawM) => {
      const n = parseChineseNumber(rawN) ?? rawN
      const m = parseChineseNumber(rawM) ?? rawM
      return makePlaceholder(spans, `A${toUnicodeSubscript(n)}${toUnicodeSuperscript(m)}`, `A_{${n}}^{${m}}`)
    }
  )

  // 8. 下标：「A 下标 N」→ aₙ（根据上下文判断大小写：若前文提到面积/点/矩阵则大写，否则数列默认小写 aₙ）
  out = out.replace(/([A-Za-z])\s*下标\s*([A-Za-z0-9一二三四五六七八九十零]+)/g, (_m, base, rawSub, offset, full) => {
    const sub = parseChineseNumber(rawSub) ?? rawSub.toLowerCase()
    const keepUpper = /[A-Z]/.test(base) && /(?:面积|点|矩阵|向量|集合|S)/.test(full.slice(Math.max(0, offset - 8), offset + 6))
    const b = keepUpper ? base.toUpperCase() : /^[XYZABC]$/.test(base) ? base.toLowerCase() : base
    return makePlaceholder(spans, `${b}${toUnicodeSubscript(sub)}`, `${b}_{${sub}}`)
  })

  // 9. 科学计数法与幂：「十的负三次方」→ 10⁻³、「X 的平方」→ x²、「S 的平方」→ S²、「X 的三次方」→ x³
  // 保留 S/F/E/P/V 等惯用大写物理/面积符号，常规未知数 X/Y/Z 转为小写
  const normVar = (v: string) => (/^[XYZ]$/.test(v) ? v.toLowerCase() : v)

  // 分数指数：「X 的二分之一次方」
  out = out.replace(
    new RegExp(`(${NUM_CN_CLASS}|${VAR_RE})\\s*的\\s*(${NUM_CN_CLASS})\\s*分之\\s*(${NUM_CN_CLASS})\\s*次方`, 'g'),
    (_m, rawBase, rawDen, rawNum) => {
      const b = parseChineseNumber(rawBase) ?? normVar(rawBase)
      const den = parseChineseNumber(rawDen) ?? rawDen
      const num = parseChineseNumber(rawNum) ?? rawNum
      return makePlaceholder(spans, `${b}${toUnicodeSuperscript(`${num}/${den}`)}`, `${b}^{\\frac{${num}}{${den}}}`)
    }
  )

  // 任意整数/负指数：「十的负三次方」「X 的三次方」「Y 的 N 次方」
  out = out.replace(
    new RegExp(`(${NUM_CN_CLASS}|${VAR_RE})\\s*的\\s*(负?${NUM_CN_CLASS}|[NMnm])\\s*次方`, 'g'),
    (_m, rawBase, rawExp) => {
      const b = parseChineseNumber(rawBase) ?? normVar(rawBase)
      const e = parseChineseNumber(rawExp) ?? rawExp.toLowerCase()
      return makePlaceholder(spans, `${b}${toUnicodeSuperscript(e)}`, `${b}^{${e}}`)
    }
  )

  // 平方 / 立方：「X 的平方」「S 的平方」「X 的立方」
  out = out.replace(new RegExp(`(${NUM_CN_CLASS}|${VAR_RE})\\s*的?平方`, 'g'), (_m, rawBase) => {
    const b = parseChineseNumber(rawBase) ?? normVar(rawBase)
    return makePlaceholder(spans, `${b}²`, `${b}^{2}`)
  })
  out = out.replace(new RegExp(`(${NUM_CN_CLASS}|${VAR_RE})\\s*的?立方`, 'g'), (_m, rawBase) => {
    const b = parseChineseNumber(rawBase) ?? normVar(rawBase)
    return makePlaceholder(spans, `${b}³`, `${b}^{3}`)
  })

  // 10. 百分数与分数：「百分之六十」→ 60%，「二分之一」→ ½，「三分之二」→ ⅔
  out = out.replace(new RegExp(`百分之\\s*(${NUM_CN_CLASS})`, 'g'), (_m, rawN) => {
    const n = parseChineseNumber(rawN)
    return n !== null ? makePlaceholder(spans, `${n}%`, `${n}\\%`) : _m
  })
  out = out.replace(new RegExp(`(${NUM_CN_CLASS})\\s*分之\\s*(${NUM_CN_CLASS})`, 'g'), (_m, rawDen, rawNum) => {
    const den = parseChineseNumber(rawDen)
    const num = parseChineseNumber(rawNum)
    if (den === null || num === null) return _m
    const key = `${num}/${den}`
    const uni = UNICODE_FRACTIONS[key] ?? `${num}/${den}`
    return makePlaceholder(spans, uni, `\\frac{${num}}{${den}}`)
  })

  // 11. 希腊字母（含语境保护的「派」→ π）
  for (const [spoken, sym] of Object.entries(rulesData.greekLetters)) {
    out = out.replace(new RegExp(spoken, 'g'), () => makePlaceholder(spans, sym.unicode, sym.latex))
  }
  if (isMathContext) {
    // 避开日常词汇「派人」「学派」「苹果派」「分派」「派遣」「派出」「一派」「流派」
    out = out.replace(/(?<![学苹分一党流门反正左老])派(?![人遣出所对头生系])/g, () => makePlaceholder(spans, 'π', '\\pi'))
  }

  // 12. 系数+变量组合：「二 X」→ 2x，「三 Y」→ 3y
  out = out.replace(new RegExp(`(${NUM_CN_CLASS})\\s*([XYZxyz])(?![A-Za-z])`, 'g'), (_m, rawN, v) => {
    const n = parseChineseNumber(rawN)
    if (n === null) return _m
    const expr = `${n}${v.toLowerCase()}`
    return makePlaceholder(spans, expr, expr)
  })

  // 13. 关系符与集合/求和/极限/三角符号
  out = out.replace(/([A-Za-z])\s*交\s*([A-Za-z])/g, (_m, a, b) => makePlaceholder(spans, `${a} ∩ ${b}`, `${a} \\cap ${b}`))
  out = out.replace(/([A-Za-z])\s*并\s*([A-Za-z])/g, (_m, a, b) => makePlaceholder(spans, `${a} ∪ ${b}`, `${a} \\cup ${b}`))
  out = out.replace(/趋近于\s*正无穷/g, () => makePlaceholder(spans, '→ +∞', '\\to +\\infty'))
  out = out.replace(/趋近于\s*负无穷/g, () => makePlaceholder(spans, '→ -∞', '\\to -\\infty'))
  out = out.replace(/趋近于/g, () => makePlaceholder(spans, ' → ', ' \\to '))

  const opTable: Array<[RegExp, string, string]> = [
    [/大于等于/g, ' ≥ ', ' \\ge '],
    [/小于等于/g, ' ≤ ', ' \\le '],
    [/不等于/g, ' ≠ ', ' \\ne '],
    [/约等于/g, ' ≈ ', ' \\approx '],
    [/正负/g, '±', '\\pm '],
    [/正无穷/g, '+∞', '+\\infty'],
    [/负无穷/g, '-∞', '-\\infty'],
    [/无穷大/g, '∞', '\\infty'],
    [/求和符号(?:西格玛)?|西格玛求和/g, '∑', '\\sum'],
    [/不属于/g, ' ∉ ', ' \\notin '],
    [/属于/g, ' ∈ ', ' \\in '],
    [/真子集/g, ' ⊊ ', ' \\subsetneq '],
    [/子集/g, ' ⊆ ', ' \\subseteq '],
    [/并集/g, ' ∪ ', ' \\cup '],
    [/交集/g, ' ∩ ', ' \\cap '],
    [/空集/g, '∅', '\\emptyset'],
    [/全等于/g, ' ≌ ', ' \\cong '],
    [/相似于/g, ' ∽ ', ' \\sim '],
    [/正弦/g, 'sin', '\\sin'],
    [/余弦/g, 'cos', '\\cos'],
    [/正切/g, 'tan', '\\tan']
  ]
  for (const [re, uni, tex] of opTable) {
    out = out.replace(re, () => makePlaceholder(spans, uni, tex))
  }

  // 14. 算术运算与数字（支持左侧负中文数如「负三加五等于二」及关系符右侧中文数字）
  out = out.replace(
    new RegExp(`(${TOKEN_OPEN}\\d+${TOKEN_CLOSE}|${NUM_CN_CLASS}|[A-Za-z])\\s*(加|减|乘以?|除以|等于|大于|小于)\\s*(${TOKEN_OPEN}\\d+${TOKEN_CLOSE}|${NUM_CN_CLASS}|[A-Za-z])`, 'g'),
    (_m, left, op, right) => {
      const lNum = left.startsWith(TOKEN_OPEN) ? null : parseChineseNumber(left)
      const l = lNum ?? (/^[XYZ]$/.test(left) ? left.toLowerCase() : left)
      const rNum = right.startsWith(TOKEN_OPEN) ? null : parseChineseNumber(right)
      const r = rNum ?? (/^[XYZ]$/.test(right) ? right.toLowerCase() : right)
      const opMap: Record<string, [string, string]> = {
        加: [' + ', ' + '],
        减: [' - ', ' - '],
        乘: ['×', ' \\times '],
        乘以: ['×', ' \\times '],
        除以: ['÷', ' \\div '],
        等于: [' = ', ' = '],
        大于: [' > ', ' > '],
        小于: [' < ', ' < ']
      }
      const [uOp, lOp] = opMap[op]
      return `${l}${makePlaceholder(spans, uOp, lOp)}${r}`
    }
  )
  // 连续运算与无左操作数比较（如 「x² + 5 等于 0」「是否大于零」「X ≥ 三」）
  out = out.replace(
    new RegExp(`\\s*(加|减|乘以?|除以|等于|大于|小于)\\s*(${TOKEN_OPEN}\\d+${TOKEN_CLOSE}|${NUM_CN_CLASS}|[A-Za-z])`, 'g'),
    (_m, op, right) => {
      const rNum = right.startsWith(TOKEN_OPEN) ? null : parseChineseNumber(right)
      const r = rNum ?? (/^[XYZ]$/.test(right) ? right.toLowerCase() : right)
      const opMap: Record<string, [string, string]> = {
        加: [' + ', ' + '],
        减: [' - ', ' - '],
        乘: ['×', ' \\times '],
        乘以: ['×', ' \\times '],
        除以: ['÷', ' \\div '],
        等于: [' = ', ' = '],
        大于: [' > ', ' > '],
        小于: [' < ', ' < ']
      }
      const [uOp, lOp] = opMap[op]
      return `${makePlaceholder(spans, uOp, lOp)}${r}`
    }
  )
  // 关系符号占位符紧跟中文数字：「X ≥ 三」→ 「x ≥ 3」、「X ≠ 零」→ 「x ≠ 0」
  out = out.replace(new RegExp(`(${TOKEN_OPEN}\\d+${TOKEN_CLOSE})\\s*(${NUM_CN_CLASS})`, 'g'), (_m, tok, rawN) => {
    const n = parseChineseNumber(rawN)
    return n !== null ? `${tok}${n}` : _m
  })
  // 关系符号左侧独立大写变量 X/Y/Z 规范为小写
  out = out.replace(new RegExp(`(?<![A-Za-z])([XYZ])(?=${TOKEN_OPEN}\\d+${TOKEN_CLOSE})`, 'g'), (_m, v) => v.toLowerCase())

  return out
}

function convertSimpleInlineMath(raw: string): { unicode: string; latex: string } {
  let u = raw
  let l = raw
  u = u.replace(/([A-Za-z])\s*的?平方/g, (_, v) => `${v.toLowerCase()}²`)
  l = l.replace(/([A-Za-z])\s*的?平方/g, (_, v) => `${v.toLowerCase()}^{2}`)
  u = u.replace(/\s*加\s*/g, '+').replace(/\s*减\s*/g, '-')
  l = l.replace(/\s*加\s*/g, '+').replace(/\s*减\s*/g, '-')
  u = u.replace(new RegExp(NUM_CN_CLASS, 'g'), (m) => parseChineseNumber(m) ?? m)
  l = l.replace(new RegExp(NUM_CN_CLASS, 'g'), (m) => parseChineseNumber(m) ?? m)
  u = u.replace(/\b([XYZ])\b/g, (_, v) => v.toLowerCase())
  l = l.replace(/\b([XYZ])\b/g, (_, v) => v.toLowerCase())
  return { unicode: u.replace(/\s+/g, ''), latex: l.replace(/\s+/g, '') }
}

/**
 * 物理公式与单位结构化转换。
 */
function transformPhysics(text: string, spans: FormulaSpan[]): string {
  let out = text

  // 常见核心公式与物理符号
  out = out.replace(/F\s*等于\s*M\s*A/gi, () => makePlaceholder(spans, 'F = ma', 'F = ma'))
  out = out.replace(/动量\s*P\s*等于\s*M\s*V/gi, () => `动量${makePlaceholder(spans, 'p = mv', 'p = mv')}`)
  out = out.replace(/二分之一\s*M\s*V\s*的?平方/gi, () => makePlaceholder(spans, '½mv²', '\\frac{1}{2}mv^{2}'))
  out = out.replace(/初速度\s*[Vv]\s*[零0]/g, () => makePlaceholder(spans, 'v₀', 'v_{0}'))
  out = out.replace(/末速度\s*[Vv]\s*(?:下标)?\s*[tT]/g, () => makePlaceholder(spans, 'vₜ', 'v_{t}'))
  out = out.replace(/[Vv]\s*零(?![\u4e00-\u9fff])/g, () => makePlaceholder(spans, 'v₀', 'v_{0}'))
  out = out.replace(/磁通量\s*(?:法伊|斐)/g, () => `磁通量${makePlaceholder(spans, 'Φ', '\\Phi')}`)
  out = out.replace(/(?:德尔塔|Δ)\s*([tTxXvVEpP])/g, (_m, v) => {
    const norm = v === 'T' || v === 'X' || v === 'V' ? v.toLowerCase() : v
    return makePlaceholder(spans, `Δ${norm}`, `\\Delta ${norm}`)
  })

  // 科学计数法 + 物理单位：「三乘十的八次方米每秒」→ 3×10⁸ m/s
  out = out.replace(
    new RegExp(`(${NUM_CN_CLASS})\\s*乘以?\\s*十的\\s*(负?${NUM_CN_CLASS})\\s*次方\\s*(米每二次方秒|米每秒|焦耳|瓦特|牛顿|帕斯卡|赫兹|欧姆|微法|伏特|安培)?`, 'g'),
    (_m, rawA, rawExp, rawUnit) => {
      const a = parseChineseNumber(rawA) ?? rawA
      const e = parseChineseNumber(rawExp) ?? rawExp
      const unitMap: Record<string, [string, string]> = {
        米每秒: [' m/s', ' \\text{ m/s}'],
        米每二次方秒: [' m/s²', ' \\text{ m/s}^{2}'],
        焦耳: [' J', ' \\text{ J}'],
        瓦特: [' W', ' \\text{ W}'],
        牛顿: [' N', ' \\text{ N}'],
        帕斯卡: [' Pa', ' \\text{ Pa}'],
        赫兹: [' Hz', ' \\text{ Hz}'],
        欧姆: [' Ω', ' \\Omega'],
        微法: [' μF', ' \\mu\\text{F}'],
        伏特: [' V', ' \\text{ V}'],
        安培: [' A', ' \\text{ A}']
      }
      const [uUnit, lUnit] = rawUnit && unitMap[rawUnit] ? unitMap[rawUnit] : ['', '']
      return makePlaceholder(spans, `${a}×10${toUnicodeSuperscript(e)}${uUnit}`, `${a}\\times 10^{${e}}${lUnit}`)
    }
  )

  // 数值 + 单位（覆盖完整高中物理力学/电学/磁学/热学/光学常用单位）
  const unitRules: Array<[string, string, string]> = [
    ['米每二次方秒', 'm/s²', '\\text{m/s}^{2}'],
    ['米每秒平方', 'm/s²', '\\text{m/s}^{2}'],
    ['米每秒', 'm/s', '\\text{m/s}'],
    ['千米每小时', 'km/h', '\\text{km/h}'],
    ['千克每立方米', 'kg/m³', '\\text{kg/m}^{3}'],
    ['电子伏特', 'eV', '\\text{eV}'],
    ['摄氏度', '℃', '^{\\circ}\\text{C}'],
    ['开尔文', 'K', '\\text{K}'],
    ['兆赫', 'MHz', '\\text{MHz}'],
    ['赫兹', 'Hz', '\\text{Hz}'],
    ['千帕', 'kPa', '\\text{kPa}'],
    ['帕斯卡', 'Pa', '\\text{Pa}'],
    ['微库', 'μC', '\\mu\\text{C}'],
    ['库仑', 'C', '\\text{C}'],
    ['纳米', 'nm', '\\text{nm}'],
    ['微米', 'μm', '\\mu\\text{m}'],
    ['牛顿', 'N', '\\text{N}'],
    ['微法', 'μF', '\\mu\\text{F}'],
    ['千欧', 'kΩ', '\\text{k}\\Omega'],
    ['欧姆', 'Ω', '\\Omega'],
    ['毫安', 'mA', '\\text{mA}'],
    ['安培', 'A', '\\text{A}'],
    ['伏特', 'V', '\\text{V}'],
    ['焦耳', 'J', '\\text{J}'],
    ['瓦特', 'W', '\\text{W}'],
    ['特斯拉', 'T', '\\text{T}']
  ]
  for (const [spokenUnit, uSym, lSym] of unitRules) {
    out = out.replace(new RegExp(`(${NUM_CN_CLASS})\\s*${spokenUnit}`, 'g'), (_m, rawN) => {
      const n = parseChineseNumber(rawN)
      if (n === null) return _m
      const sep = uSym === '℃' ? '' : ' '
      return makePlaceholder(spans, `${n}${sep}${uSym}`, `${n}${sep === ' ' ? '\\ ' : ''}${lSym}`)
    })
    if (spokenUnit === '欧姆' || spokenUnit === '微法' || spokenUnit === '千欧') {
      out = out.replace(new RegExp(spokenUnit, 'g'), () => makePlaceholder(spans, uSym, lSym))
    }
  }

  return transformMath(out, spans, true)
}

/**
 * 化学式、离子、反应符号与单位转换（强语境判断：日常讨论“硫酸为什么可以反应”保留中文，不机械全替换）。
 */
function transformChemistry(text: string, spans: FormulaSpan[]): string {
  let out = text

  // 1. 离子（带“离子”字样本身即明确化学符号语境）
  for (const ion of rulesData.chemistryIons) {
    out = out.replace(new RegExp(ion.spoken, 'g'), () => makePlaceholder(spans, ion.unicode, ion.latex))
  }

  // 2. 可逆反应与化学单位：「一摩尔每升」→ 1 mol/L、「二摩尔」→ 2 mol
  out = out.replace(/可逆反应(?:符号)?|可逆号/g, () => makePlaceholder(spans, '⇌', '\\rightleftharpoons'))
  out = out.replace(new RegExp(`(${NUM_CN_CLASS})\\s*摩尔每升`, 'g'), (_m, rawN) => {
    const n = parseChineseNumber(rawN) ?? rawN
    return makePlaceholder(spans, `${n} mol/L`, `${n}\\ \\text{mol/L}`)
  })
  out = out.replace(new RegExp(`(${NUM_CN_CLASS})\\s*克每摩尔`, 'g'), (_m, rawN) => {
    const n = parseChineseNumber(rawN) ?? rawN
    return makePlaceholder(spans, `${n} g/mol`, `${n}\\ \\text{g/mol}`)
  })
  out = out.replace(new RegExp(`(${NUM_CN_CLASS})\\s*摩尔(?![每])`, 'g'), (_m, rawN) => {
    const n = parseChineseNumber(rawN) ?? rawN
    return makePlaceholder(spans, `${n} mol`, `${n}\\ \\text{mol}`)
  })

  // 3. 明确产物气体/沉淀及有机基团（always=true 始终转）
  for (const c of rulesData.chemistryCompounds) {
    if (c.always) {
      out = out.replace(new RegExp(c.spoken, 'g'), () => makePlaceholder(spans, c.unicode, c.latex))
    }
  }

  // 4. 普通化学物质名称：判断是否为“纯讨论/问句中文语境”（如「硫酸为什么可以和这个物质反应」「氢氧化钠有什么性质」）
  //    仅当句子包含化学式/方程式/反应生成/浓度/滴加/短语式表达，或整句就是物质名时，才转为化学式！
  const isProseQuestion =
    /(?:为什么|怎么会|有什么性质|的作用|的用途|是什么颜色|保存方法|注意事项)/.test(out) &&
    !/(?:生成|反应生成|化学式|方程式|加|等于|→|⇌|mol\/L|沉淀|气体|离子)/.test(out)

  if (!isProseQuestion) {
    for (const c of rulesData.chemistryCompounds) {
      if (c.always) continue
      out = out.replace(new RegExp(c.spoken, 'g'), () => makePlaceholder(spans, c.unicode, c.latex))
    }
  }

  // 5. 方程式连接词（仅替换符号，绝不擅自配平或补全用户未说的物质）
  out = out.replace(/\s*生成\s*/g, () => makePlaceholder(spans, ' → ', ' \\rightarrow '))
  out = out.replace(/加热条件/g, () => makePlaceholder(spans, '△', '\\Delta'))
  out = out.replace(/沉淀符号/g, () => makePlaceholder(spans, '↓', '\\downarrow'))
  out = out.replace(/气体符号/g, () => makePlaceholder(spans, '↑', '\\uparrow'))

  return out
}

/**
 * 生物基因型、遗传符号与专有名词转换。
 */
function transformBiology(text: string, spans: FormulaSpan[]): string {
  let out = text

  // 1. 基因型：「大 A 小 a 大 B 小 b」→ AaBb，「大 A 小 a 自交」→ Aa × Aa
  out = out.replace(
    /((?:(?:大|小)\s*[A-Za-z]\s*){2,6})自交/g,
    (_m, rawGeno) => {
      const geno = parseGenotype(rawGeno)
      return makePlaceholder(spans, `${geno} × ${geno}`, `${geno} \\times ${geno}`)
    }
  )
  out = out.replace(
    /((?:(?:大|小)\s*[A-Za-z]\s*){2,6})\s*(?:与|和|杂交|测交)\s*((?:(?:大|小)\s*[A-Za-z]\s*){2,6})/g,
    (_m, g1, g2) => {
      const a = parseGenotype(g1)
      const b = parseGenotype(g2)
      return makePlaceholder(spans, `${a} × ${b}`, `${a} \\times ${b}`)
    }
  )
  out = out.replace(/((?:(?:大|小)\s*[A-Za-z]\s*){2,6})/g, (_m, rawGeno) => {
    const geno = parseGenotype(rawGeno)
    return makePlaceholder(spans, geno, geno)
  })

  // 2. 染色体组倍体：「二倍体二 N 等于四」→ 2n = 4、「单倍体 N 等于七」→ n = 7
  out = out.replace(
    new RegExp(`(二倍体|单倍体|三倍体|四倍体|多倍体)?\\s*(${NUM_CN_CLASS})?\\s*[nN]\\s*等于\\s*(${NUM_CN_CLASS})`, 'g'),
    (_m, prefix, rawK, rawTotal) => {
      const k = rawK ? (parseChineseNumber(rawK) ?? rawK) : ''
      const tot = parseChineseNumber(rawTotal) ?? rawTotal
      const expr = `${k}n = ${tot}`
      return `${prefix ?? ''}${makePlaceholder(spans, expr, expr)}`
    }
  )

  // 2b. 遗传性状分离比：「九比三比三比一」→ 9:3:3:1、「三比一」→ 3:1
  out = out.replace(
    new RegExp(`(${NUM_CN_CLASS})(?:\\s*比\\s*(${NUM_CN_CLASS})){1,4}`, 'g'),
    (full) => {
      const parts = full.split(/\s*比\s*/).map((p) => parseChineseNumber(p))
      if (parts.some((p) => p === null)) return full
      const expr = parts.join(':')
      return makePlaceholder(spans, expr, expr)
    }
  )

  // 3. 生物英文专有名词标准大小写（mrna/trna/rrna/dna/rna/atp/adp/nadph）与上下标
  const bioAcronyms: Array<[RegExp, string]> = [
    [/(?<![A-Za-z])mrna(?![A-Za-z])/gi, 'mRNA'],
    [/(?<![A-Za-z])trna(?![A-Za-z])/gi, 'tRNA'],
    [/(?<![A-Za-z])rrna(?![A-Za-z])/gi, 'rRNA'],
    [/(?<![A-Za-z])nadph(?![A-Za-z])/gi, 'NADPH'],
    [/(?<![A-Za-z])nadh(?![A-Za-z])/gi, 'NADH'],
    [/(?<![A-Za-z])dna(?![A-Za-z])/gi, 'DNA'],
    [/(?<![A-Za-z])rna(?![A-Za-z])/gi, 'RNA'],
    [/(?<![A-Za-z])atp(?![A-Za-z])/gi, 'ATP'],
    [/(?<![A-Za-z])adp(?![A-Za-z])/gi, 'ADP']
  ]
  for (const [re, target] of bioAcronyms) {
    out = out.replace(re, target)
  }
  for (const term of rulesData.biologyTerms) {
    out = out.replace(new RegExp(term.spoken, 'gi'), () => makePlaceholder(spans, term.unicode, term.latex))
  }

  return out
}

function parseGenotype(raw: string): string {
  let res = ''
  const re = /(大|小)\s*([A-Za-z])/g
  let m: RegExpExecArray | null
  while ((m = re.exec(raw)) !== null) {
    res += m[1] === '大' ? m[2].toUpperCase() : m[2].toLowerCase()
  }
  return res || raw.trim()
}

// ---------- 5. 个人学科词典规则与冲突检测 ----------

export interface RuleConflict {
  ruleA: string
  ruleB: string
  reason: string
}

export function detectRuleConflicts(rules: readonly SubjectDictRule[]): RuleConflict[] {
  const conflicts: RuleConflict[] = []
  const enabled = rules.filter((r) => r.enabled && r.from.trim())
  for (let i = 0; i < enabled.length; i++) {
    for (let j = i + 1; j < enabled.length; j++) {
      const a = enabled[i]
      const b = enabled[j]
      const sameFrom =
        a.caseSensitive || b.caseSensitive ? a.from === b.from : a.from.toLowerCase() === b.from.toLowerCase()
      if (!sameFrom) continue
      const overlap =
        a.subjects.length === 0 || b.subjects.length === 0 || a.subjects.some((s) => b.subjects.includes(s))
      if (overlap && a.to !== b.to) {
        conflicts.push({
          ruleA: a.id,
          ruleB: b.id,
          reason: `「${a.from}」在相同学科下同时映射到「${a.to}」与「${b.to}」`
        })
      }
    }
  }
  return conflicts
}

function applyCustomDictRules(
  text: string,
  subject: Exclude<SubjectMode, 'auto'>,
  rules: readonly SubjectDictRule[] | undefined,
  applied: string[]
): string {
  if (!rules?.length) return text
  const eligible = rules
    .filter((r) => r.enabled && r.from.trim() && (r.subjects.length === 0 || r.subjects.includes(subject)))
    .sort((a, b) => b.priority - a.priority || b.from.length - a.from.length)

  let out = text
  for (const r of eligible) {
    const escaped = r.from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(escaped, r.caseSensitive ? 'g' : 'gi')
    if (re.test(out)) {
      out = out.replace(re, r.to)
      applied.push(`dict:${r.from}->${r.to}`)
    }
  }
  return out
}

// ---------- 6. 格式渲染器（Unicode / LaTeX / Markdown，中英混合仅包裹公式部分） ----------

function renderPlaceholders(template: string, spans: readonly FormulaSpan[], format: FormulaOutputFormat): string {
  if (format === 'unicode') {
    return template
      .replace(new RegExp(`${TOKEN_OPEN}(\\d+)${TOKEN_CLOSE}`, 'g'), (_m, idx) => spans[Number(idx)]?.unicode ?? '')
      .replace(/\s{2,}/g, ' ')
      .trim()
  }

  if (format === 'latex') {
    return template
      .replace(new RegExp(`${TOKEN_OPEN}(\\d+)${TOKEN_CLOSE}`, 'g'), (_m, idx) => spans[Number(idx)]?.latex ?? '')
      .replace(/\s*\+\s*/g, '+')
      .replace(/\s{2,}/g, ' ')
      .trim()
  }

  // Markdown 数学公式：将连续的公式占位符/数字/运算符/变量合并为单个 $...$ 区间，保留正常中文在 $ 外面！
  const mathClusterRe = new RegExp(
    `(?:${TOKEN_OPEN}\\d+${TOKEN_CLOSE})(?:[\\sA-Za-z0-9+\\-*/=()^_.,]*(?:${TOKEN_OPEN}\\d+${TOKEN_CLOSE}|[A-Za-z0-9]))*`,
    'g'
  )
  return template
    .replace(mathClusterRe, (cluster) => {
      const inner = cluster
        .replace(new RegExp(`${TOKEN_OPEN}(\\d+)${TOKEN_CLOSE}`, 'g'), (_m, idx) => spans[Number(idx)]?.latex ?? '')
        .replace(/\s*\+\s*/g, '+')
        .replace(/\s{2,}/g, ' ')
        .trim()
      return inner ? `$${inner}$` : ''
    })
    .replace(/\s{2,}/g, ' ')
    .trim()
}

// ---------- 7. 主入口：完整本地转换管线 ----------

export function transformSpeechText(rawText: string, opts: SpeechEngineOptions): SpeechTransformResult {
  const appliedRules: string[] = []
  const raw = String(rawText ?? '')

  // 1. 可选语音快捷指令
  if (opts.enableVoiceCommands) {
    const cmd = detectVoiceCommand(raw)
    if (cmd) {
      return {
        rawText: raw,
        cleanedText: raw,
        localConvertedText: raw,
        finalText: '',
        detectedSubject: opts.subject === 'auto' ? 'daily' : opts.subject,
        format: opts.format,
        appliedRules: [`command:${cmd.type}`],
        command: cmd
      }
    }
  }

  // 2. 口语清理 + 语义去重 + 口误修正 + 专有名词纠错
  let cleaned = raw
  if (opts.enableOralCleanup !== false) {
    const next = cleanOralFillers(cleaned, opts.style, opts.enableAutoFormat)
    if (next !== cleaned) appliedRules.push('oral_cleanup')
    cleaned = next
  }
  if (opts.enableDedup !== false) {
    const next = deduplicateStutter(cleaned)
    if (next !== cleaned) appliedRules.push('dedup')
    cleaned = next
  }
  if (opts.enableSelfCorrection !== false) {
    const next = applySelfCorrection(cleaned)
    if (next !== cleaned) appliedRules.push('self_correction')
    cleaned = next
  }
  if (opts.enableProperNouns !== false) {
    const next = normalizeProperNouns(cleaned)
    if (next !== cleaned) appliedRules.push('proper_nouns')
    cleaned = next
  }

  // 3. 判定学科（auto 自动识别；显式模式直接使用）
  const detectedSubject: Exclude<SubjectMode, 'auto'> =
    opts.subject === 'auto' ? detectSubjectMode(cleaned) : opts.subject

  // 4. 应用用户个人学科纠错词典
  let working = applyCustomDictRules(cleaned, detectedSubject, opts.customRules, appliedRules)

  // 5. 按学科执行结构化公式转换
  const spans: FormulaSpan[] = []
  if (detectedSubject === 'math') {
    working = transformMath(working, spans, true)
    if (spans.length) appliedRules.push('subject:math')
  } else if (detectedSubject === 'physics') {
    working = transformPhysics(working, spans)
    if (spans.length) appliedRules.push('subject:physics')
  } else if (detectedSubject === 'chemistry') {
    working = transformChemistry(working, spans)
    if (spans.length) appliedRules.push('subject:chemistry')
  } else if (detectedSubject === 'biology') {
    working = transformBiology(working, spans)
    if (spans.length) appliedRules.push('subject:biology')
  }

  // 6. 渲染目标输出格式（Unicode / LaTeX / Markdown）
  let rendered = renderPlaceholders(working, spans, opts.format)

  // 7. 智能断句与编号列表排版
  if (opts.enableAutoFormat !== false) {
    const formatted = applyAutoFormatting(rendered, detectedSubject)
    if (formatted !== rendered) appliedRules.push('auto_format')
    rendered = formatted
  }

  return {
    rawText: raw,
    cleanedText: cleaned,
    localConvertedText: rendered,
    finalText: rendered,
    detectedSubject,
    format: opts.format,
    appliedRules
  }
}

export function getSubjectHotwords(subject: SubjectMode): string[] {
  const hw = rulesData.subjectHotwords
  switch (subject) {
    case 'math':
      return [...hw.math]
    case 'physics':
      return [...hw.physics, ...hw.math.slice(0, 12)]
    case 'chemistry':
      return [...hw.chemistry]
    case 'biology':
      return [...hw.biology]
    case 'auto':
      return [...hw.math.slice(0, 15), ...hw.physics.slice(0, 10), ...hw.chemistry.slice(0, 10), ...hw.biology.slice(0, 10), ...hw.programming.slice(0, 15)]
    default:
      return [...hw.programming]
  }
}
