// 三层热词系统与模型热词能力配置表（参考 Speakmore vocabulary/support.mjs）
// - 第一层：ASR 模型热词（仅对真实支持的引擎启用，不支持的模型明确标示限制，绝不伪造支持）
// - 第二层：大模型上下文词典（按学科动态挑词 + 严格字数预算控 Token）
// - 第三层：本地确定性纠错（由 speech-engine.ts 执行，离线 100% 可用）
import { getSubjectHotwords, type SubjectMode } from './speech-engine'

export type HotwordLayerKind = 'none' | 'prompt' | 'context' | 'hotwords'

export interface ModelHotwordCapability {
  id: string
  name: string
  supported: boolean
  kind: HotwordLayerKind
  maxTerms: number
  maxChars: number
  maxTermChars: number
  supportsDynamicUpdate: boolean
  supportsOffline: boolean
  note: string
}

export const MODEL_HOTWORD_CAPABILITIES: readonly ModelHotwordCapability[] = Object.freeze([
  {
    id: 'local:sensevoice',
    name: '本机 SenseVoice (sherpa-onnx int8)',
    supported: false,
    kind: 'none',
    maxTerms: 0,
    maxChars: 0,
    maxTermChars: 0,
    supportsDynamicUpdate: false,
    supportsOffline: true,
    note: '本机 SenseVoice 识别层不支持热词；自动通过第二层大模型词典与第三层本地确定性纠错生效。'
  },
  {
    id: 'bailian:qwen3-asr-flash-realtime',
    name: '阿里云百炼 Qwen3-ASR Flash 实时',
    supported: true,
    kind: 'context',
    maxTerms: 150,
    maxChars: 1500,
    maxTermChars: 24,
    supportsDynamicUpdate: true,
    supportsOffline: false,
    note: '使用官方 Realtime WebSocket 协议，通过 session.update 的 corpus.text 实时注入当前学科与个人词典上下文，无需预创建词表。'
  },
  {
    id: 'bailian:fun-asr-realtime',
    name: '阿里云百炼 Fun-ASR 实时',
    supported: true,
    kind: 'hotwords',
    maxTerms: 500,
    maxChars: 4000,
    maxTermChars: 15,
    supportsDynamicUpdate: true,
    supportsOffline: false,
    note: '通过 DashScope 专属热词表 API 生效（禁用上下文前缀注入以防词表吐入正文）。'
  },
  {
    id: 'bailian:paraformer-realtime-v2',
    name: '阿里云百炼 Paraformer v2',
    supported: true,
    kind: 'hotwords',
    maxTerms: 500,
    maxChars: 4000,
    maxTermChars: 15,
    supportsDynamicUpdate: true,
    supportsOffline: false,
    note: '支持 DashScope 热词表动态同步。'
  },
  {
    id: 'groq:whisper-large-v3-turbo',
    name: 'Groq Whisper Large v3 Turbo',
    supported: true,
    kind: 'context',
    maxTerms: 60,
    maxChars: 220,
    maxTermChars: 24,
    supportsDynamicUpdate: true,
    supportsOffline: false,
    note: '通过 Whisper prompt 上下文偏置，受 224 token 上限约束，仅送高优先级与当前学科核心词。'
  },
  {
    id: 'siliconflow:sensevoice',
    name: '硅基流动 SenseVoice 云端',
    supported: false,
    kind: 'none',
    maxTerms: 0,
    maxChars: 0,
    maxTermChars: 0,
    supportsDynamicUpdate: false,
    supportsOffline: false,
    note: '云端 SenseVoice 接口不支持热词参数；由第二层大模型词典与第三层本地规则兜底。'
  },
  {
    id: 'llm:polish',
    name: '大模型纯文字纠错/润色（第二层）',
    supported: true,
    kind: 'prompt',
    maxTerms: 120,
    maxChars: 1600,
    maxTermChars: 40,
    supportsDynamicUpdate: true,
    supportsOffline: false,
    note: '按当前学科动态裁剪词表注入系统提示词，控制 Token 消耗并防止硬塞无关词。'
  },
  {
    id: 'llm:multimodal_direct',
    name: '多模态音频直出模型（模式 C）',
    supported: true,
    kind: 'prompt',
    maxTerms: 150,
    maxChars: 2000,
    maxTermChars: 40,
    supportsDynamicUpdate: true,
    supportsOffline: false,
    note: '将当前学科核心词与用户个人词典随音频系统提示词发送，一次完成识别与整理。'
  }
])

export function getCapabilityById(id: string): ModelHotwordCapability {
  return (
    MODEL_HOTWORD_CAPABILITIES.find((c) => c.id === id) ?? {
      id,
      name: id,
      supported: false,
      kind: 'none',
      maxTerms: 0,
      maxChars: 0,
      maxTermChars: 0,
      supportsDynamicUpdate: false,
      supportsOffline: false,
      note: '未知模型，默认按不支持识别层热词处理。'
    }
  )
}

/**
 * 参考 Speakmore：基本平面以外字符（扩展区汉字/表情）按 4 计算预算长度，避免挤爆底层模型 Token 上限。
 */
export function termBudgetLength(term: string): number {
  return [...term].reduce((sum, ch) => sum + ((ch.codePointAt(0) ?? 0) > 0xffff ? 4 : 1), 0)
}

export function normalizeHotword(raw: string): string {
  return String(raw ?? '')
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, (run) => (/\s/u.test(run) ? ' ' : ''))
    .trim()
}

/**
 * 按模型能力上限与当前学科场景动态挑选热词：
 * 1. 用户个人词典最优先；
 * 2. 其次按当前学科（数学/物理/化学/生物/日常编程）动态补充相关词，绝不每次倾倒全量词典；
 * 3. 按 NFKC 小写去重，并严格遵守 maxTerms / maxChars / maxTermChars 上限。
 */
export function selectDynamicHotwords(params: {
  subject: SubjectMode
  userTerms: readonly string[]
  capabilityId: string
}): string[] {
  const cap = getCapabilityById(params.capabilityId)
  if (!cap.supported || cap.maxTerms <= 0 || cap.maxChars <= 0) return []

  const candidates = [...params.userTerms, ...getSubjectHotwords(params.subject)]
  const seen = new Set<string>()
  const picked: string[] = []
  let usedChars = 0

  for (const raw of candidates) {
    if (picked.length >= cap.maxTerms) break
    const term = normalizeHotword(raw)
    if (!term) continue
    if ([...term].length > cap.maxTermChars) continue
    const key = term.normalize('NFKC').toLowerCase()
    if (seen.has(key)) continue
    const cost = termBudgetLength(term) + (picked.length > 0 ? 1 : 0)
    if (usedChars + cost > cap.maxChars) continue
    seen.add(key)
    picked.push(term)
    usedChars += cost
  }
  return picked
}
