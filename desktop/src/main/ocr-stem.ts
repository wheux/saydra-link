// 拍题 / 截图多模态 OCR + 数理化生 LaTeX 公式识别引擎（无强 Electron 绑定，支持注入 vision 适配器单测）
// - 自动复用用户已配置的百炼 API Key（qwen-vl-plus）、硅基流动（Qwen2.5-VL）、Groq Vision 或自定义多模态服务，零额外配密钥门槛
// - 精准提取高中数学、物理、化学、生物题干、条件、小题编号 (1)(2) 与公式（Markdown $...$ / LaTeX / Unicode 三格式）
import { randomUUID } from 'node:crypto'
import type { OcrStemResult } from '../shared/lan-types'
import { transformSpeechText, type FormulaOutputFormat, type SubjectDictRule, type SubjectMode } from '../shared/speech-engine'
import { apiRequest, type Endpoint } from './llm'

export interface VisionTarget {
  endpoint: Endpoint
  model: string
}

export type VisionRequester = (target: VisionTarget, systemPrompt: string, imageDataUrl: string, userText: string) => Promise<string>

const VISION_MODEL_HINT_RE = /(vl|vision|omni|gpt-4o|gpt-4\.1|gpt-5|claude-3|claude-4|gemini|pixtral|llama-4|qwen3)/i

/**
 * 规范化图片输入为标准 Data URL（支持纯 base64 或已有 data:image/...;base64,...）。
 */
export function normalizeImageDataUrl(raw: string, mimeHint = 'image/png'): string | null {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return null
  if (/^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+$/i.test(trimmed)) {
    return trimmed.replace(/\s+/g, '')
  }
  const cleanB64 = trimmed.replace(/\s+/g, '')
  if (/^[A-Za-z0-9+/=]{32,}$/.test(cleanB64)) {
    const safeMime = /^image\/[a-z0-9.+-]+$/i.test(mimeHint) ? mimeHint : 'image/png'
    return `data:${safeMime};base64,${cleanB64}`
  }
  return null
}

/**
 * 构建面向高中数理化生拍题/截图识别的严格防幻觉 System Prompt。
 */
export function buildStemOcrSystemPrompt(subject: SubjectMode, format: FormulaOutputFormat): string {
  const subjectHint: Record<SubjectMode, string> = {
    daily: '通用中英文图文、课堂板书与笔记',
    math: '高中数学题目（重点保护函数、导数、积分、向量、矩阵、数列上下标、集合、不等式组、几何符号）',
    physics: '高中物理题目（重点保护物理量上下标如 v_0/E_k/Δt、矢量符号、希腊字母、国际单位与科学计数法）',
    chemistry: '高中化学题目（重点保护化学式上下标、离子电荷、反应条件、可逆符号 ⇌、气体 ↑ 与沉淀 ↓、有机官能团）',
    biology: '高中生物题目（重点保护基因型 AaBb、世代 F_1/F_2、DNA/RNA/ATP 专有名词、遗传系谱与分离比）',
    auto: '高中数理化生学科题目、试卷截图或课堂讲义（自动判断学科语境）'
  }

  const formatRule =
    format === 'latex'
      ? '【输出格式：纯 LaTeX】所有数学/物理/化学公式使用标准 LaTeX 语法输出（多行方程组使用 aligned/cases），中文题干保持原样，不包裹 ```latex 代码块围栏。'
      : format === 'unicode'
        ? '【输出格式：易读 Unicode 学科纯文本】尽量使用标准 Unicode 上下标与学科符号（如 x²、v₀、Δt、≥、≠、⇌、↑、↓、α、β），适合直接粘贴进普通聊天框或纯文本笔记。'
        : '【输出格式：Markdown + LaTeX 数学公式】行内公式与变量统一使用 `$...$` 包裹，独立成行的核心方程/公式组使用 `$$...$$` 包裹；保留原题的小题序号（如 `(1)` `(2)` 或 `①` `②`）与选项排版（`A.` `B.` `C.` `D.`）。'

  return [
    '你是一位严谨的高中理科试卷与公式 OCR 提取专家。',
    `当前识别场景：${subjectHint[subject] ?? subjectHint.auto}。`,
    formatRule,
    '【严格准则】',
    '1. 只忠实提取图片中的题干文字、公式、数值、选项和图表关键标注（如有几何图/电路图/坐标图，可用一行简短括号 `[图示说明：...]` 客观描述图中已知标注，绝不编造图中不存在的条件）。',
    '2. 绝对不要解答题目！绝对不要输出解题过程、答案或寒暄语！',
    '3. 不要用 ```markdown 或 ``` 代码块包裹整个输出，直接输出干净的正文，方便用户一键粘贴后向 AI 提问或记笔记。',
    '4. 若图片完全模糊无法辨认任何文字或公式，仅输出 `<无法辨认>`。'
  ].join('\n')
}

/**
 * 清理模型可能多包的外层 Markdown 代码围栏，并按需应用本地学科词典增强。
 */
export function cleanStemOcrOutput(
  rawModelOutput: string,
  subject: SubjectMode,
  format: FormulaOutputFormat,
  userRules: SubjectDictRule[] = []
): string {
  let text = String(rawModelOutput ?? '').trim()
  if (!text) return ''

  // 剥离最外层误包的 ```markdown ... ``` 或 ```latex ... ``` 围栏
  const fenced = /^```(?:markdown|md|latex|tex|text)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(text)
  if (fenced) {
    text = fenced[1].trim()
  }

  if (text === '<无法辨认>') return ''

  if (format === 'unicode' && userRules.length > 0) {
    const transformed = transformSpeechText(text, {
      subject,
      format: 'unicode',
      enableOralCleanup: false,
      enableDedup: false,
      enableSelfCorrection: false,
      customRules: userRules
    })
    return transformed.localConvertedText.trim()
  }
  return text
}

/**
 * 默认基于标准 OpenAI 兼容 `/chat/completions` Vision 接口的请求实现。
 * 注意：不设 temperature=0，采用 0.2 兼顾公式符号准确性与防重复循环。
 */
export const defaultVisionRequester: VisionRequester = async (target, systemPrompt, imageDataUrl, userText) => {
  const body = {
    model: target.model,
    temperature: 0.2,
    messages: [
      { role: 'system', content: systemPrompt },
      {
        role: 'user',
        content: [
          {
            type: 'image_url',
            image_url: { url: imageDataUrl }
          },
          {
            type: 'text',
            text: userText
          }
        ]
      }
    ]
  }

  const res = (await apiRequest(
    target.endpoint,
    '/chat/completions',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    },
    { timeoutMs: 35_000, attempts: 2 }
  )) as {
    choices?: Array<{ message?: { content?: string } }>
  }
  return String(res?.choices?.[0]?.message?.content ?? '')
}

/**
 * 从当前用户已配置的密钥池中按优先级解析可用的多模态视觉模型列表（主备自动回退）。
 */
export function buildVisionTargets(candidates: {
  bailianKey?: string
  siliconflowKey?: string
  groqKey?: string
  customServices?: Array<{ baseUrl: string; apiKey: string; model: string; name?: string }>
}): VisionTarget[] {
  const targets: VisionTarget[] = []

  // 1. 用户显式配置了包含视觉模型名称的自定义 OpenAI 兼容服务优先
  for (const svc of candidates.customServices ?? []) {
    if (svc.baseUrl && svc.apiKey && svc.model && VISION_MODEL_HINT_RE.test(svc.model)) {
      targets.push({
        endpoint: { name: svc.name || '自定义多模态服务', baseUrl: svc.baseUrl.replace(/\/+$/, ''), apiKey: svc.apiKey },
        model: svc.model
      })
    }
  }

  // 2. 复用阿里云百炼 API Key（千问 VL 对中文试卷与数理化公式识别准确率极高）
  if (candidates.bailianKey?.trim()) {
    targets.push({
      endpoint: {
        name: '阿里云百炼 (Qwen-VL)',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKey: candidates.bailianKey.trim()
      },
      model: 'qwen-vl-plus'
    })
  }

  // 3. 复用硅基流动 API Key
  if (candidates.siliconflowKey?.trim()) {
    targets.push({
      endpoint: {
        name: '硅基流动 (Qwen2.5-VL)',
        baseUrl: 'https://api.siliconflow.cn/v1',
        apiKey: candidates.siliconflowKey.trim()
      },
      model: 'Qwen/Qwen2.5-VL-72B-Instruct'
    })
  }

  // 4. 复用 Groq API Key
  if (candidates.groqKey?.trim()) {
    targets.push({
      endpoint: {
        name: 'Groq Vision',
        baseUrl: 'https://api.groq.com/openai/v1',
        apiKey: candidates.groqKey.trim()
      },
      model: 'meta-llama/llama-4-scout-17b-16e-instruct'
    })
  }

  return targets
}

export async function recognizeStemImage(params: {
  imageDataUrl: string
  subject?: SubjectMode
  format?: FormulaOutputFormat
  customPromptHint?: string
  userRules?: SubjectDictRule[]
  targets: VisionTarget[]
  requester?: VisionRequester
}): Promise<OcrStemResult> {
  const t0 = performance.now()
  const id = randomUUID()
  const subject: SubjectMode = params.subject ?? 'auto'
  const format: FormulaOutputFormat = params.format ?? 'markdown'

  const normalizedUrl = normalizeImageDataUrl(params.imageDataUrl)
  if (!normalizedUrl) {
    return {
      ok: false,
      id,
      text: '',
      subject,
      format,
      deliveryStatus: 'error',
      elapsedMs: Math.round(performance.now() - t0),
      error: '图片数据格式无效或为空'
    }
  }

  if (!params.targets.length) {
    return {
      ok: false,
      id,
      text: '',
      subject,
      format,
      deliveryStatus: 'error',
      elapsedMs: Math.round(performance.now() - t0),
      error: '尚未配置可用的视觉识别密钥（在「设置 → 模型服务」填写阿里云百炼、硅基流动、Groq 或多模态自定义服务 Key 后即可直接使用拍题识公式）'
    }
  }

  const systemPrompt = buildStemOcrSystemPrompt(subject, format)
  const userText = params.customPromptHint?.trim()
    ? `请提取图中的题目文字与公式。补充要求：${params.customPromptHint.trim()}`
    : '请完整、准确地提取图中的题目文字、条件、选项与数理化公式（不要解题）。'
  const requester = params.requester ?? defaultVisionRequester

  const errors: string[] = []
  for (const target of params.targets) {
    try {
      const rawModelText = await requester(target, systemPrompt, normalizedUrl, userText)
      const cleaned = cleanStemOcrOutput(rawModelText, subject, format, params.userRules)
      if (!cleaned) {
        return {
          ok: false,
          id,
          text: '',
          rawModelText,
          subject,
          format,
          deliveryStatus: 'error',
          modelUsed: `${target.endpoint.name} (${target.model})`,
          elapsedMs: Math.round(performance.now() - t0),
          error: '未能从图片中辨认出清晰的文字或公式，请重拍并保持光线充足、对焦清晰'
        }
      }
      return {
        ok: true,
        id,
        text: cleaned,
        rawModelText,
        subject,
        format,
        modelUsed: `${target.endpoint.name} (${target.model})`,
        elapsedMs: Math.round(performance.now() - t0)
      }
    } catch (err) {
      errors.push(`${target.endpoint.name}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  return {
    ok: false,
    id,
    text: '',
    subject,
    format,
    deliveryStatus: 'error',
    elapsedMs: Math.round(performance.now() - t0),
    error: `拍题公式识别请求失败（${errors.join('；')}）`
  }
}
