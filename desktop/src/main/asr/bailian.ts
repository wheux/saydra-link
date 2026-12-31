// 阿里云百炼（DashScope / Model Studio）实时流式语音识别引擎（可扩展多协议架构）：
// 1. qwen3-asr-flash-realtime：采用官方 OpenAI-Realtime 兼容 WebSocket 协议
//    (wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3-asr-flash-realtime)
//    - 握手携带 Authorization: Bearer <key> 与 OpenAI-Beta: realtime=v1
//    - 发送 session.update（含 input_audio_format=pcm, sample_rate=16000, corpus.text 动态热词上下文）
//    - 持续发送 Base64 PCM16 帧（input_audio_buffer.append）
//    - 实时解析 conversation.item.input_audio_transcription.text (text + stash) 与 .completed (transcript)
//    - 停止时发送 input_audio_buffer.commit + session.finish 并等待 session.finished 完整尾句确认
// 2. fun-asr-realtime / paraformer-realtime-v2：保留原 DashScope Inference 双工协议
//    (wss://dashscope.aliyuncs.com/api-ws/v1/inference) 与专属热词表 API。
// 无 Electron 强依赖，可直接运行 Node 自动化测试。
import { createHash, randomUUID } from 'node:crypto'
import type { AsrUsageStats, BailianAsrModel, BailianModelMeta } from '../../shared/types'
import { ApiError, apiRequest, type Endpoint } from '../llm'

export const BAILIAN_WS_URL = 'wss://dashscope.aliyuncs.com/api-ws/v1/inference'
export const BAILIAN_REALTIME_WS_BASE = 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime'
export const BAILIAN_COMPAT_BASE = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
export const BAILIAN_CUSTOMIZATION_BASE = 'https://dashscope.aliyuncs.com/api/v1/services/audio/asr'
export const DEFAULT_BAILIAN_MODEL: BailianAsrModel = 'fun-asr-realtime'

/**
 * 可扩展百炼实时 ASR 模型目录：后续新增云端模型只需在此注册元信息与协议适配器。
 */
export const BAILIAN_MODEL_CATALOG: readonly BailianModelMeta[] = Object.freeze([
  {
    id: 'qwen3-asr-flash-realtime',
    label: 'Qwen3-ASR Flash 实时（千问实时识别）',
    protocol: 'qwen-realtime',
    supportsRealtime: true,
    supportsMixedZhEn: true,
    supportsPunctuation: true,
    hotwordMethod: 'corpus_context',
    hotwordDesc: '通过 Realtime session.update 的 corpus.text 动态注入学科与个人词典上下文',
    description: '通义千问新一代实时流式语音识别，中英混合与标点表现优异，采用官方 Realtime WebSocket 协议，支持边说边出字幕与动态修正。',
    recommended: true
  },
  {
    id: 'fun-asr-realtime',
    label: 'Fun-ASR 实时',
    protocol: 'dashscope-inference',
    supportsRealtime: true,
    supportsMixedZhEn: true,
    supportsPunctuation: true,
    hotwordMethod: 'dashscope_vocabulary',
    hotwordDesc: '通过 DashScope 专属热词表 API（vocabulary_id）生效',
    description: '百炼经典低延迟实时语音识别模型，支持预编译专属热词表与实时流式断句。'
  },
  {
    id: 'paraformer-realtime-v2',
    label: 'Paraformer v2 实时',
    protocol: 'dashscope-inference',
    supportsRealtime: true,
    supportsMixedZhEn: true,
    supportsPunctuation: true,
    hotwordMethod: 'dashscope_vocabulary',
    hotwordDesc: '通过 DashScope 专属热词表 API（vocabulary_id）生效',
    description: '成熟稳定的多语种实时识别模型，支持中英混说与专属热词表动态更新。'
  }
])

export function getBailianModelMeta(model: BailianAsrModel): BailianModelMeta {
  return BAILIAN_MODEL_CATALOG.find((m) => m.id === model) ?? BAILIAN_MODEL_CATALOG[0]
}

export function isQwenRealtimeModel(model: BailianAsrModel): boolean {
  return getBailianModelMeta(model).protocol === 'qwen-realtime'
}

export function buildQwenRealtimeWsUrl(model: BailianAsrModel = 'qwen3-asr-flash-realtime'): string {
  return `${BAILIAN_REALTIME_WS_BASE}?model=${encodeURIComponent(model)}`
}

const CONNECT_TIMEOUT_MS = 8_000
const FINISH_TIMEOUT_MS = 12_000
const MAX_PENDING_BYTES = 16_000 * 2 * 30 // 预连接缓存上限 30 秒 (~960 KB)
const RETRY_CHUNK_SAMPLES = 3_200 // 200 ms / 帧
const QWEN_CHUNK_BYTES = 3_200 // 100 ms @ 16kHz PCM16 Mono
const MAX_HOTWORDS = 500
const MAX_HOTWORD_LEN = 20

export const bailianCompatEndpoint = (apiKey: string): Endpoint => ({
  name: '阿里云百炼',
  baseUrl: BAILIAN_COMPAT_BASE,
  apiKey
})

export const bailianCustomizationEndpoint = (apiKey: string): Endpoint => ({
  name: '阿里云百炼',
  baseUrl: BAILIAN_CUSTOMIZATION_BASE,
  apiKey
})

// 最小 WebSocket 接口抽象，支持离线单元测试注入 Mock Socket
export interface WsLike {
  send(data: string | Uint8Array): void
  close(code?: number, reason?: string): void
  addEventListener(type: 'open', listener: () => void): void
  addEventListener(type: 'message', listener: (ev: { data: unknown }) => void): void
  addEventListener(type: 'error', listener: (ev: { message?: string; error?: { message?: string } }) => void): void
  addEventListener(type: 'close', listener: (ev: { code?: number; reason?: string }) => void): void
}

export type SocketFactory = (url: string, headers: Record<string, string>) => WsLike

type NodeWebSocketCtor = new (url: string, init: { headers: Record<string, string> }) => WsLike

const defaultSocketFactory: SocketFactory = (url, headers) =>
  new (WebSocket as unknown as NodeWebSocketCtor)(url, { headers })

/** 16 kHz Mono Float32 (-1..1) 转 Little-Endian 有符号 16-bit PCM 字节 */
export function floatToInt16Pcm(samples: Float32Array): Uint8Array {
  const out = new Int16Array(samples.length)
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff)
  }
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength)
}

/** 拼接多段已确认识别文本：中文自带标点直接拼接，相邻英文/数字补空格 */
export function joinBailianSentences(parts: string[], formatPauses = false): string {
  return parts
    .map((p) => p.trim())
    .filter(Boolean)
    .reduce((acc, p) => {
      if (/[A-Za-z0-9]$/.test(acc) && /^[A-Za-z0-9]/.test(p)) return acc + ' ' + p
      // 仅在有明确分句提示的中文片段边界补逗号，避免拆开公式和单位。
      if (formatPauses && /[\p{Script=Han}]{3}$/u.test(acc) &&
          /^(?:然后|接下来|但是|所以|接着|另外|还有|我想|请问|你帮我|我们再)/u.test(p)) {
        return acc + '，' + p
      }
      return acc + p
    }, '')
}

export function mapBailianError(code?: string, message?: string): ApiError {
  const c = (code ?? '').toLowerCase()
  const detail = message || code || '实时识别失败'
  if (/invalid.?api.?key|unauthorized|access.?denied|forbidden|auth|authentication/.test(c)) {
    return new ApiError(`阿里云百炼 API key 无效或无权访问（${detail}）`, 'auth', '阿里云百炼')
  }
  if (/arrearage|quota|throttl|rate.?limit|limit.?exceeded|insufficient/.test(c)) {
    const msg = /arrearage|insufficient/.test(c)
      ? '阿里云百炼账户余额不足或免费额度已用完'
      : `阿里云百炼请求受限（${detail}）`
    return new ApiError(msg, 'rate_limit', '阿里云百炼')
  }
  if (/model.?not.?found|invalid.?model|not.?supported/.test(c)) {
    return new ApiError(`阿里云百炼模型不可用或未开通权限（${detail}）`, 'auth', '阿里云百炼')
  }
  if (/timeout/.test(c)) {
    return new ApiError('阿里云百炼实时识别超时', 'timeout', '阿里云百炼')
  }
  return new ApiError(`阿里云百炼识别失败：${detail}`, 'server', '阿里云百炼')
}

export interface BailianStreamOptions {
  formatPauses?: boolean
  apiKey: string
  model?: BailianAsrModel
  vocabularyId?: string
  /** 供 qwen3-asr-flash-realtime 注入的动态上下文热词列表（学科词库 + 个人词典） */
  corpusTerms?: readonly string[]
  /** 是否开启服务端 VAD（默认 true 以支持长语音自动分段；结束时仍会 commit/finish 保证尾句完整） */
  useServerVad?: boolean
  onText?: (settled: string[], tail: string) => void
  connectTimeoutMs?: number
  maxPendingBytes?: number
  createSocket?: SocketFactory
}

export interface BailianStreamMetrics {
  connectMs: number | null
  recognizeMs: number | null
  audioMs: number
  model: BailianAsrModel
}

export interface BailianStream {
  push(chunk: Float32Array): void
  finish(timeoutMs?: number): Promise<string>
  abort(): void
  getMetrics(): BailianStreamMetrics
}

// ---------- 运行期统计（内存中累加，可配合 settings 持久化） ----------

let runtimeUsage: AsrUsageStats = {
  totalSessions: 0,
  totalAudioMs: 0,
  lastConnectMs: null,
  lastRecognizeMs: null,
  lastModel: '',
  lastError: null,
  updatedAt: 0
}

export function hydrateAsrUsageStats(saved: AsrUsageStats | null): void {
  if (saved) runtimeUsage = { ...saved }
}

export function getAsrUsageStats(): AsrUsageStats {
  return { ...runtimeUsage }
}

export function resetAsrUsageStats(): AsrUsageStats {
  runtimeUsage = {
    totalSessions: 0,
    totalAudioMs: 0,
    lastConnectMs: null,
    lastRecognizeMs: null,
    lastModel: '',
    lastError: null,
    updatedAt: Date.now()
  }
  return { ...runtimeUsage }
}

export function recordAsrUsage(entry: {
  model: string
  audioMs: number
  connectMs?: number | null
  recognizeMs?: number | null
  error?: string | null
}): AsrUsageStats {
  runtimeUsage = {
    totalSessions: runtimeUsage.totalSessions + 1,
    totalAudioMs: runtimeUsage.totalAudioMs + Math.max(0, Math.round(entry.audioMs)),
    lastConnectMs: entry.connectMs !== undefined ? entry.connectMs : runtimeUsage.lastConnectMs,
    lastRecognizeMs: entry.recognizeMs !== undefined ? entry.recognizeMs : runtimeUsage.lastRecognizeMs,
    lastModel: entry.model,
    lastError: entry.error ?? null,
    updatedAt: Date.now()
  }
  return { ...runtimeUsage }
}

// ---------- 协议 1：Qwen3-ASR-Flash-Realtime 官方 OpenAI-Realtime 兼容协议 ----------

interface QwenRealtimeEvent {
  type?: string
  event_id?: string
  item_id?: string
  text?: string
  stash?: string
  transcript?: string
  delta?: string
  error?: {
    code?: string
    type?: string
    message?: string
  }
}

/** 构造注入给 Qwen3-ASR corpus.text 的上下文文本（严控字数，防词表污染正文） */
export function buildQwenCorpusText(terms?: readonly string[]): string {
  if (!terms?.length) return ''
  const seen = new Set<string>()
  const picked: string[] = []
  let chars = 0
  for (const raw of terms) {
    const clean = raw.trim()
    if (!clean || clean.length > 24) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    if (chars + clean.length + 1 > 1200) break
    seen.add(key)
    picked.push(clean)
    chars += clean.length + 1
    if (picked.length >= 120) break
  }
  return picked.join('、')
}

// Only suppress long, ordered copies of the actual per-session prompt at a segment boundary.
export function stripCorpusEcho(text: string, corpus: string): string {
  if (!corpus || text.length < 19) return text
  const normalize = (value: string) => value.replace(/\s+/g, '').toLowerCase()
  const terms = corpus.split('、').map(normalize)
  const fields = text.split(/[、，,；;。\n]+/)
  if (fields.length < 10) return text
  const start = terms.indexOf(normalize(fields[0]))
  if (start < 0) return text
  let count = 0
  let cursor = start
  // ASR can skip entries (e.g. GitHub, Gemini) while reciting the prompt.
  for (const field of fields) {
    const next = terms.indexOf(normalize(field), cursor)
    if (next < 0 || next - cursor > 3) break
    cursor = next + 1
    count++
  }
  if (count < 10) return text
  let offset = 0
  for (const delimiter of text.matchAll(/[、，,；;。\n]+/g)) {
    offset = delimiter.index! + delimiter[0].length
    if (--count === 0) return text.slice(offset).trimStart()
  }
  return ''
}


export function createQwenRealtimeStream(opts: BailianStreamOptions): BailianStream {
  const model: BailianAsrModel = opts.model ?? 'qwen3-asr-flash-realtime'
  const createSocket = opts.createSocket ?? defaultSocketFactory
  const connectTimeoutMs = opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS
  const maxPendingBytes = opts.maxPendingBytes ?? MAX_PENDING_BYTES
  const useServerVad = opts.useServerVad !== false

  let state: 'connecting' | 'configuring' | 'ready' | 'finishing' | 'done' | 'failed' | 'aborted' = 'connecting'
  let finishRequested = false
  let pending: Uint8Array[] = []
  let pendingBytes = 0
  let totalAudioBytes = 0
  let hasUncommittedAudio = false

  // 按 item_id 有序去重存储已定稿句子，防止服务端重推或 VAD 多段导致重复上屏
  const settledOrder: string[] = []
  const settledMap = new Map<string, string>()
  let synthCounter = 0
  let activeItemId = ''
  let activeStableText = ''
  let activeStashText = ''
  let lastShown = ''

  const startedAt = performance.now()
  let connectMs: number | null = null
  let finishStartedAt = 0
  let recognizeMs: number | null = null

  let connectTimer: ReturnType<typeof setTimeout> | undefined
  let finishTimer: ReturnType<typeof setTimeout> | undefined
  let sessionConfigFallbackTimer: ReturnType<typeof setTimeout> | undefined
  let failure: ApiError | null = null
  let finalText = ''
  let finishResolve: ((text: string) => void) | null = null
  let finishReject: ((err: ApiError) => void) | null = null
  let ws: WsLike | null = null

  const clearTimers = () => {
    clearTimeout(connectTimer)
    clearTimeout(finishTimer)
    clearTimeout(sessionConfigFallbackTimer)
    connectTimer = finishTimer = sessionConfigFallbackTimer = undefined
  }

  const corpusText = buildQwenCorpusText(opts.corpusTerms)
  const settledList = (): string[] =>
    settledOrder.map((id) => stripCorpusEcho(settledMap.get(id) ?? '', corpusText)).filter(Boolean)

  const currentTail = (): string => {
    // 若当前活跃 item 已经定稿入 settledMap，则不再重复展示为 tail
    if (activeItemId && settledMap.has(activeItemId)) return ''
    return stripCorpusEcho((activeStableText + activeStashText).trim(), corpusText)
  }

  const emitText = () => {
    if (!opts.onText) return
    const list = settledList()
    const tail = currentTail()
    const key = `${list.join('\u0000')}\n${tail}`
    if (key === lastShown) return
    lastShown = key
    opts.onText(list, tail)
  }

  const closeQuietly = () => {
    const sock = ws
    ws = null
    if (!sock) return
    try {
      sock.close(1000)
    } catch {}
  }

  const fail = (err: ApiError) => {
    if (state === 'done' || state === 'failed' || state === 'aborted') return
    state = 'failed'
    failure = err
    pending = []
    pendingBytes = 0
    clearTimers()
    closeQuietly()
    const rej = finishReject
    finishResolve = finishReject = null
    rej?.(err)
  }

  const complete = () => {
    if (state === 'done' || state === 'failed' || state === 'aborted') return
    state = 'done'
    if (finishStartedAt > 0) recognizeMs = Math.round(performance.now() - finishStartedAt)
    clearTimers()
    const parts = settledList()
    const leftover = currentTail()
    if (leftover && !parts.includes(leftover)) parts.push(leftover)
    finalText = joinBailianSentences(parts, opts.formatPauses)
    closeQuietly()
    const res = finishResolve
    finishResolve = finishReject = null
    res?.(finalText)
  }

  const sendAudioBytes = (bytes: Uint8Array): boolean => {
    if (!ws) return false
    for (let off = 0; off < bytes.byteLength; off += QWEN_CHUNK_BYTES) {
      const slice = bytes.subarray(off, Math.min(bytes.byteLength, off + QWEN_CHUNK_BYTES))
      const b64 = Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength).toString('base64')
      try {
        ws.send(
          JSON.stringify({
            event_id: `evt_${randomUUID().slice(0, 12)}`,
            type: 'input_audio_buffer.append',
            audio: b64
          })
        )
        hasUncommittedAudio = true
      } catch {
        fail(new ApiError('向千问实时识别发送音频帧失败', 'network', '阿里云百炼'))
        return false
      }
    }
    return true
  }

  const sendFinishSequence = () => {
    if (!ws || state !== 'ready') return
    state = 'finishing'
    try {
      // 手动模式（turn_detection=null）或存在未提交尾帧时先显式 commit，再发 session.finish 确保尾句不丢
      if (!useServerVad && hasUncommittedAudio) {
        ws.send(
          JSON.stringify({
            event_id: `evt_${randomUUID().slice(0, 12)}`,
            type: 'input_audio_buffer.commit'
          })
        )
      }
      ws.send(
        JSON.stringify({
          event_id: `evt_${randomUUID().slice(0, 12)}`,
          type: 'session.finish'
        })
      )
    } catch {
      fail(new ApiError('发送千问实时识别结束指令失败', 'network', '阿里云百炼'))
    }
  }

  const markReadyAndFlush = () => {
    if (state !== 'configuring' && state !== 'connecting') return
    clearTimeout(connectTimer)
    clearTimeout(sessionConfigFallbackTimer)
    connectTimer = sessionConfigFallbackTimer = undefined
    if (connectMs === null) connectMs = Math.round(performance.now() - startedAt)
    state = 'ready'
    for (const chunk of pending) {
      if (!sendAudioBytes(chunk)) return
    }
    pending = []
    pendingBytes = 0
    if (finishRequested) sendFinishSequence()
  }

  let sessionUpdateSent = false
  const sendSessionUpdate = () => {
    if (!ws || sessionUpdateSent || state === 'failed' || state === 'aborted' || state === 'done') return
    sessionUpdateSent = true
    state = 'configuring'
    const transcriptionCfg: Record<string, unknown> = {
      language: 'zh'
    }
    if (corpusText) {
      transcriptionCfg.corpus = { text: corpusText }
    }
    const payload = {
      event_id: `evt_${randomUUID().slice(0, 12)}`,
      type: 'session.update',
      session: {
        modalities: ['text'],
        input_audio_format: 'pcm',
        sample_rate: 16_000,
        input_audio_transcription: transcriptionCfg,
        turn_detection: useServerVad
          ? {
              type: 'server_vad',
              threshold: 0.2,
              silence_duration_ms: 800
            }
          : null
      }
    }
    try {
      ws.send(JSON.stringify(payload))
    } catch {
      fail(new ApiError('发送千问实时会话配置失败', 'network', '阿里云百炼'))
      return
    }
    // 防御个别兼容网关不回传 session.updated：1.2s 后自动进入就绪态
    sessionConfigFallbackTimer = setTimeout(() => {
      if (state === 'configuring') markReadyAndFlush()
    }, 1_200)
  }

  const startConnect = () => {
    connectTimer = setTimeout(() => {
      fail(new ApiError('连接阿里云百炼千问实时识别超时', 'timeout', '阿里云百炼'))
    }, connectTimeoutMs)

    try {
      ws = createSocket(buildQwenRealtimeWsUrl(model), {
        Authorization: `Bearer ${opts.apiKey}`,
        'OpenAI-Beta': 'realtime=v1'
      })
    } catch (err) {
      fail(new ApiError(`创建千问实时连接失败：${(err as Error).message || String(err)}`, 'network', '阿里云百炼'))
      return
    }

    let opened = false
    ws.addEventListener('open', () => {
      if (state !== 'connecting' || !ws) return
      opened = true
      connectMs = Math.round(performance.now() - startedAt)
      // 建连后立即下发 session.update（若服务端随后发 session.created 不会重复发）
      sendSessionUpdate()
    })

    ws.addEventListener('message', (ev) => {
      if (state === 'done' || state === 'failed' || state === 'aborted') return
      let msg: QwenRealtimeEvent
      try {
        msg = JSON.parse(String(ev.data)) as QwenRealtimeEvent
      } catch {
        return
      }
      const type = String(msg.type ?? '')
      if (type === 'session.created') {
        if (!sessionUpdateSent) sendSessionUpdate()
        return
      }
      if (type === 'session.updated') {
        markReadyAndFlush()
        return
      }
      // 实时流式中间结果：包含已相对稳定的 text 与待定动态修正 stash
      if (
        type === 'conversation.item.input_audio_transcription.text' ||
        type === 'conversation.item.input_audio_transcription.delta'
      ) {
        const itemId = msg.item_id || activeItemId || `item_${++synthCounter}`
        if (itemId !== activeItemId && activeItemId && !settledMap.has(activeItemId)) {
          const prev = (activeStableText + activeStashText).trim()
          if (prev) {
            settledOrder.push(activeItemId)
            settledMap.set(activeItemId, prev)
          }
          activeStableText = ''
          activeStashText = ''
        }
        activeItemId = itemId
        if (type === 'conversation.item.input_audio_transcription.delta') {
          activeStableText += String(msg.delta ?? '')
          activeStashText = ''
        } else {
          activeStableText = String(msg.text ?? '')
          activeStashText = String(msg.stash ?? '')
        }
        emitText()
        return
      }
      // 单句/整段最终确认结果
      if (type === 'conversation.item.input_audio_transcription.completed') {
        const itemId = msg.item_id || activeItemId || `item_${++synthCounter}`
        const finalized = String(msg.transcript ?? msg.text ?? '').trim()
        if (finalized) {
          if (!settledMap.has(itemId)) settledOrder.push(itemId)
          settledMap.set(itemId, finalized)
        }
        if (itemId === activeItemId) {
          activeStableText = ''
          activeStashText = ''
        }
        emitText()
        return
      }
      if (type === 'conversation.item.input_audio_transcription.failed') {
        fail(mapBailianError(msg.error?.code || msg.error?.type, msg.error?.message || '千问实时转写失败'))
        return
      }
      if (type === 'session.finished') {
        complete()
        return
      }
      if (type === 'error') {
        fail(mapBailianError(msg.error?.code || msg.error?.type, msg.error?.message))
      }
    })

    ws.addEventListener('error', (ev) => {
      const detail = ev.message || ev.error?.message || ''
      fail(
        new ApiError(
          opened ? `千问实时识别连接中断${detail ? `（${detail}）` : ''}` : '无法连接千问实时识别，请检查网络或百炼 API key',
          'network',
          '阿里云百炼'
        )
      )
    })

    ws.addEventListener('close', (ev) => {
      if (state === 'done' || state === 'failed' || state === 'aborted') return
      // 若已发出 session.finish 且服务端以正常码 1000 关闭，视为正常结束（避免丢尾句）
      if (state === 'finishing' && (ev.code === 1000 || ev.code === 1005)) {
        complete()
        return
      }
      fail(
        new ApiError(
          `千问实时识别连接提前关闭（${ev.code ?? 0}${ev.reason ? `: ${ev.reason}` : ''}）`,
          'network',
          '阿里云百炼'
        )
      )
    })
  }

  startConnect()

  return {
    push(chunk) {
      if (!chunk.length || state === 'finishing' || state === 'done' || state === 'failed' || state === 'aborted') return
      const bytes = floatToInt16Pcm(chunk)
      totalAudioBytes += bytes.byteLength
      if (state === 'connecting' || state === 'configuring') {
        if (pendingBytes + bytes.byteLength <= maxPendingBytes) {
          pending.push(bytes)
          pendingBytes += bytes.byteLength
        }
        return
      }
      if (state === 'ready' && ws) {
        sendAudioBytes(bytes)
      }
    },
    finish(timeoutMs = FINISH_TIMEOUT_MS) {
      if (state === 'done') return Promise.resolve(finalText)
      if (state === 'failed') return Promise.reject(failure ?? new ApiError('千问实时识别失败', 'network', '阿里云百炼'))
      if (state === 'aborted') return Promise.reject(new ApiError('千问实时识别已取消', 'network', '阿里云百炼'))
      finishRequested = true
      finishStartedAt = performance.now()
      return new Promise<string>((resolve, reject) => {
        finishResolve = resolve
        finishReject = reject
        finishTimer = setTimeout(() => {
          fail(new ApiError('等待千问实时识别最终结果超时', 'timeout', '阿里云百炼'))
        }, timeoutMs)
        if (state === 'ready') sendFinishSequence()
      })
    },
    abort() {
      if (state === 'done' || state === 'aborted') return
      state = 'aborted'
      pending = []
      pendingBytes = 0
      clearTimers()
      closeQuietly()
      const rej = finishReject
      finishResolve = finishReject = null
      rej?.(new ApiError('千问实时识别已取消', 'network', '阿里云百炼'))
    },
    getMetrics() {
      return {
        connectMs,
        recognizeMs,
        audioMs: Math.round((totalAudioBytes / 32_000) * 1000),
        model
      }
    }
  }
}

// ---------- 协议 2：DashScope Inference 双工协议（Fun-ASR / Paraformer） ----------

interface DashScopeMessage {
  header?: {
    event?: string
    task_id?: string
    error_code?: string
    error_message?: string
  }
  payload?: {
    output?: {
      sentence?: {
        sentence_id?: number
        text?: string
        end_time?: number | null
        sentence_end?: boolean
        stash?: { text?: string }
      }
    }
  }
}

function createDashScopeInferenceStream(opts: BailianStreamOptions): BailianStream {
  const model = opts.model ?? DEFAULT_BAILIAN_MODEL
  const taskId = randomUUID()
  const createSocket = opts.createSocket ?? defaultSocketFactory
  const connectTimeoutMs = opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS
  const maxPendingBytes = opts.maxPendingBytes ?? MAX_PENDING_BYTES

  let state: 'connecting' | 'ready' | 'finishing' | 'done' | 'failed' | 'aborted' = 'connecting'
  let finishRequested = false
  let pending: Uint8Array[] = []
  let pendingBytes = 0
  let totalAudioBytes = 0

  const settledOrder: number[] = []
  const settledMap = new Map<number, string>()
  let synthId = -1
  let tail = ''
  let lastShown = ''

  const startedAt = performance.now()
  let connectMs: number | null = null
  let finishStartedAt = 0
  let recognizeMs: number | null = null

  let connectTimer: ReturnType<typeof setTimeout> | undefined
  let finishTimer: ReturnType<typeof setTimeout> | undefined
  let failure: ApiError | null = null
  let finalText = ''
  let finishResolve: ((text: string) => void) | null = null
  let finishReject: ((err: ApiError) => void) | null = null
  let ws: WsLike | null = null

  const clearTimers = () => {
    clearTimeout(connectTimer)
    clearTimeout(finishTimer)
    connectTimer = finishTimer = undefined
  }

  const settledList = (): string[] => settledOrder.map((id) => settledMap.get(id) ?? '').filter(Boolean)

  const emitText = () => {
    if (!opts.onText) return
    const list = settledList()
    const key = `${list.join('\u0000')}\n${tail}`
    if (key === lastShown) return
    lastShown = key
    opts.onText(list, tail)
  }

  const closeQuietly = () => {
    const sock = ws
    ws = null
    if (!sock) return
    try {
      sock.close(1000)
    } catch {}
  }

  const fail = (err: ApiError) => {
    if (state === 'done' || state === 'failed' || state === 'aborted') return
    state = 'failed'
    failure = err
    pending = []
    pendingBytes = 0
    clearTimers()
    closeQuietly()
    const rej = finishReject
    finishResolve = finishReject = null
    rej?.(err)
  }

  const complete = () => {
    if (state === 'done' || state === 'failed' || state === 'aborted') return
    state = 'done'
    if (finishStartedAt > 0) recognizeMs = Math.round(performance.now() - finishStartedAt)
    clearTimers()
    const parts = settledList()
    if (tail.trim()) parts.push(tail.trim())
    finalText = joinBailianSentences(parts, opts.formatPauses)
    closeQuietly()
    const res = finishResolve
    finishResolve = finishReject = null
    res?.(finalText)
  }

  const sendFinish = () => {
    if (!ws || state !== 'ready') return
    state = 'finishing'
    try {
      ws.send(
        JSON.stringify({
          header: { action: 'finish-task', task_id: taskId, streaming: 'duplex' },
          payload: { input: {} }
        })
      )
    } catch {
      fail(new ApiError('发送百炼结束指令失败', 'network', '阿里云百炼'))
    }
  }

  const startConnect = () => {
    connectTimer = setTimeout(() => {
      fail(new ApiError('连接阿里云百炼实时识别超时', 'timeout', '阿里云百炼'))
    }, connectTimeoutMs)

    try {
      ws = createSocket(BAILIAN_WS_URL, { Authorization: `Bearer ${opts.apiKey}` })
    } catch (err) {
      fail(new ApiError(`创建百炼连接失败：${(err as Error).message || String(err)}`, 'network', '阿里云百炼'))
      return
    }

    let opened = false
    ws.addEventListener('open', () => {
      if (state !== 'connecting' || !ws) return
      opened = true
      const parameters: Record<string, unknown> = { format: 'pcm', sample_rate: 16_000 }
      if (opts.vocabularyId) parameters.vocabulary_id = opts.vocabularyId
      try {
        ws.send(
          JSON.stringify({
            header: { action: 'run-task', task_id: taskId, streaming: 'duplex' },
            payload: {
              task_group: 'audio',
              task: 'asr',
              function: 'recognition',
              model,
              parameters,
              input: {}
            }
          })
        )
      } catch {
        fail(new ApiError('发送百炼启动指令失败', 'network', '阿里云百炼'))
      }
    })

    ws.addEventListener('message', (ev) => {
      if (state === 'done' || state === 'failed' || state === 'aborted') return
      let msg: DashScopeMessage
      try {
        msg = JSON.parse(String(ev.data)) as DashScopeMessage
      } catch {
        return
      }
      const event = msg.header?.event
      if (event === 'task-started') {
        clearTimeout(connectTimer)
        connectTimer = undefined
        if (state !== 'connecting' || !ws) return
        connectMs = Math.round(performance.now() - startedAt)
        state = 'ready'
        for (const chunk of pending) {
          try {
            ws.send(chunk)
          } catch {
            fail(new ApiError('向阿里云百炼发送音频失败', 'network', '阿里云百炼'))
            return
          }
        }
        pending = []
        pendingBytes = 0
        if (finishRequested) sendFinish()
        return
      }
      if (event === 'result-generated') {
        const s = msg.payload?.output?.sentence
        if (!s) return
        const text = String(s.text ?? '').trim()
        const isFinal = s.sentence_end === true || (s.end_time !== null && s.end_time !== undefined)
        if (isFinal) {
          if (text) {
            const id = typeof s.sentence_id === 'number' ? s.sentence_id : synthId--
            if (!settledMap.has(id)) settledOrder.push(id)
            settledMap.set(id, text)
          }
          tail = String(s.stash?.text ?? '').trim()
        } else {
          tail = text
        }
        emitText()
        return
      }
      if (event === 'task-finished') {
        complete()
        return
      }
      if (event === 'task-failed') {
        fail(mapBailianError(msg.header?.error_code, msg.header?.error_message))
      }
    })

    ws.addEventListener('error', (ev) => {
      const detail = ev.message || ev.error?.message || ''
      fail(
        new ApiError(
          opened ? `阿里云百炼连接中断${detail ? `（${detail}）` : ''}` : '无法连接阿里云百炼实时识别，请检查网络或 API key',
          'network',
          '阿里云百炼'
        )
      )
    })

    ws.addEventListener('close', (ev) => {
      if (state === 'done' || state === 'failed' || state === 'aborted') return
      fail(
        new ApiError(
          `阿里云百炼连接提前关闭（${ev.code ?? 0}${ev.reason ? `: ${ev.reason}` : ''}）`,
          'network',
          '阿里云百炼'
        )
      )
    })
  }

  startConnect()

  return {
    push(chunk) {
      if (!chunk.length || state === 'finishing' || state === 'done' || state === 'failed' || state === 'aborted') return
      const bytes = floatToInt16Pcm(chunk)
      totalAudioBytes += bytes.byteLength
      if (state === 'connecting') {
        if (pendingBytes + bytes.byteLength <= maxPendingBytes) {
          pending.push(bytes)
          pendingBytes += bytes.byteLength
        }
        return
      }
      if (state === 'ready' && ws) {
        try {
          ws.send(bytes)
        } catch {
          fail(new ApiError('向阿里云百炼发送音频失败', 'network', '阿里云百炼'))
        }
      }
    },
    finish(timeoutMs = FINISH_TIMEOUT_MS) {
      if (state === 'done') return Promise.resolve(finalText)
      if (state === 'failed') return Promise.reject(failure ?? new ApiError('阿里云百炼识别失败', 'network', '阿里云百炼'))
      if (state === 'aborted') return Promise.reject(new ApiError('阿里云百炼识别已取消', 'network', '阿里云百炼'))
      finishRequested = true
      finishStartedAt = performance.now()
      return new Promise<string>((resolve, reject) => {
        finishResolve = resolve
        finishReject = reject
        finishTimer = setTimeout(() => {
          fail(new ApiError('等待阿里云百炼最终结果超时', 'timeout', '阿里云百炼'))
        }, timeoutMs)
        if (state === 'ready') sendFinish()
      })
    },
    abort() {
      if (state === 'done' || state === 'aborted') return
      state = 'aborted'
      pending = []
      pendingBytes = 0
      clearTimers()
      closeQuietly()
      const rej = finishReject
      finishResolve = finishReject = null
      rej?.(new ApiError('阿里云百炼识别已取消', 'network', '阿里云百炼'))
    },
    getMetrics() {
      return {
        connectMs,
        recognizeMs,
        audioMs: Math.round((totalAudioBytes / 32_000) * 1000),
        model
      }
    }
  }
}

/**
 * 统一入口：按模型协议自动分发至 Qwen Realtime 协议或 DashScope Inference 协议。
 */
export function createBailianStream(opts: BailianStreamOptions): BailianStream {
  const model = opts.model ?? DEFAULT_BAILIAN_MODEL
  if (isQwenRealtimeModel(model)) {
    return createQwenRealtimeStream({ ...opts, model })
  }
  return createDashScopeInferenceStream({ ...opts, model })
}

/**
 * 完整 PCM 回放识别（用于历史重试、备用识别模型回退与实际音频测试）。
 */
export async function transcribeBailianPcm(
  apiKey: string,
  pcm: Float32Array,
  opts: {
    model?: BailianAsrModel
    vocabularyId?: string
    corpusTerms?: readonly string[]
    createSocket?: SocketFactory
  } = {}
): Promise<string> {
  const model = opts.model ?? DEFAULT_BAILIAN_MODEL
  const stream = createBailianStream({
    apiKey,
    model,
    vocabularyId: opts.vocabularyId,
    corpusTerms: opts.corpusTerms,
    useServerVad: false, // 离线整段回放使用手动 commit 确保零漏字
    maxPendingBytes: Number.POSITIVE_INFINITY,
    createSocket: opts.createSocket
  })
  for (let off = 0; off < pcm.length; off += RETRY_CHUNK_SAMPLES) {
    stream.push(pcm.subarray(off, Math.min(pcm.length, off + RETRY_CHUNK_SAMPLES)))
  }
  const timeoutMs = Math.max(FINISH_TIMEOUT_MS, Math.min(45_000, Math.round((pcm.length / 16_000) * 600) + 8_000))
  const text = await stream.finish(timeoutMs)
  const m = stream.getMetrics()
  recordAsrUsage({ model, audioMs: m.audioMs, connectMs: m.connectMs, recognizeMs: m.recognizeMs })
  return text
}

/**
 * 测试百炼 API 连接与指定实时识别模型握手，返回真实连接耗时与识别响应耗时。
 */
export async function checkBailianKey(
  apiKey: string,
  model: BailianAsrModel = DEFAULT_BAILIAN_MODEL,
  opts: { createSocket?: SocketFactory } = {}
): Promise<{ connectMs: number; recognizeMs: number }> {
  const t0 = performance.now()
  if (!opts.createSocket) {
    await apiRequest(bailianCompatEndpoint(apiKey), '/models', { method: 'GET' }, { timeoutMs: 10_000, attempts: 1 })
  }
  const probe = createBailianStream({
    apiKey,
    model,
    useServerVad: false,
    connectTimeoutMs: 8_000,
    createSocket: opts.createSocket
  })
  await probe.finish(8_000)
  const m = probe.getMetrics()
  return {
    connectMs: m.connectMs ?? Math.round(performance.now() - t0),
    recognizeMs: m.recognizeMs ?? 0
  }
}

/**
 * 实际语音识别测试：传入一段 16kHz PCM（用户现录或测试音）验证完整上传、识别与收尾延迟。
 */
export async function testBailianRecognition(
  apiKey: string,
  model: BailianAsrModel,
  pcm: Float32Array,
  opts: { vocabularyId?: string; corpusTerms?: readonly string[]; createSocket?: SocketFactory } = {}
): Promise<{ transcript: string; connectMs: number; recognizeMs: number; audioMs: number }> {
  const stream = createBailianStream({
    apiKey,
    model,
    vocabularyId: opts.vocabularyId,
    corpusTerms: opts.corpusTerms,
    useServerVad: false,
    maxPendingBytes: Number.POSITIVE_INFINITY,
    createSocket: opts.createSocket
  })
  for (let off = 0; off < pcm.length; off += RETRY_CHUNK_SAMPLES) {
    stream.push(pcm.subarray(off, Math.min(pcm.length, off + RETRY_CHUNK_SAMPLES)))
  }
  const transcript = await stream.finish(15_000)
  const m = stream.getMetrics()
  return {
    transcript,
    connectMs: m.connectMs ?? 0,
    recognizeMs: m.recognizeMs ?? 0,
    audioMs: m.audioMs
  }
}

// ---------- 专属热词表同步（仅 Fun-ASR / Paraformer 使用；Qwen3-ASR 改走 corpus.text 动态上下文） ----------

export interface BailianVocabState {
  keyHash: string
  model: BailianAsrModel
  termsHash: string
  vocabularyId: string
}

let vocabCache: BailianVocabState | null = null
let vocabInFlight: Promise<string | undefined> | null = null

const sha = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16)

export function cleanHotwords(terms: string[]): Array<{ text: string; weight: number; lang: 'zh' | 'en' }> {
  const seen = new Set<string>()
  const out: Array<{ text: string; weight: number; lang: 'zh' | 'en' }> = []
  for (const raw of terms) {
    const text = raw.trim()
    if (!text || text.length > MAX_HOTWORD_LEN) continue
    const key = text.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ text, weight: 4, lang: /[A-Za-z]/.test(text) ? 'en' : 'zh' })
    if (out.length >= MAX_HOTWORDS) break
  }
  return out
}

export function hydrateBailianVocabularyCache(saved: BailianVocabState | null): void {
  vocabCache = saved
}

export function getCachedBailianVocabularyId(apiKey: string, model: BailianAsrModel): string | undefined {
  if (isQwenRealtimeModel(model)) return undefined
  if (!vocabCache || !apiKey) return undefined
  if (vocabCache.keyHash !== sha(apiKey) || vocabCache.model !== model) return undefined
  return vocabCache.vocabularyId
}

export function resetBailianVocabularyCache(): void {
  vocabCache = null
}

export function syncBailianVocabulary(
  apiKey: string,
  model: BailianAsrModel,
  terms: string[],
  onSaved?: (state: BailianVocabState | null) => void
): Promise<string | undefined> {
  if (!apiKey || isQwenRealtimeModel(model)) return Promise.resolve(undefined)
  const words = cleanHotwords(terms)
  if (!words.length) {
    vocabCache = null
    return Promise.resolve(undefined)
  }
  const keyHash = sha(apiKey)
  const termsHash = sha(words.map((w) => w.text).join('\n'))
  if (vocabCache && vocabCache.keyHash === keyHash && vocabCache.model === model && vocabCache.termsHash === termsHash) {
    return Promise.resolve(vocabCache.vocabularyId)
  }
  if (vocabInFlight) return vocabInFlight

  vocabInFlight = (async () => {
    const ep = bailianCustomizationEndpoint(apiKey)
    const reuseId = vocabCache && vocabCache.keyHash === keyHash && vocabCache.model === model ? vocabCache.vocabularyId : ''
    try {
      if (reuseId) {
        await apiRequest(
          ep,
          '/customization',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: 'speech-biasing',
              input: { action: 'update_vocabulary', vocabulary_id: reuseId, vocabulary: words }
            })
          },
          { timeoutMs: 10_000, attempts: 1 }
        )
        vocabCache = { keyHash, model, termsHash, vocabularyId: reuseId }
        onSaved?.(vocabCache)
        return reuseId
      }
    } catch {
      // 旧词表可能在远端被删：重建
    }
    try {
      const res = await apiRequest(
        ep,
        '/customization',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'speech-biasing',
            input: { action: 'create_vocabulary', target_model: model, prefix: 'saydra', vocabulary: words }
          })
        },
        { timeoutMs: 10_000, attempts: 1 }
      )
      const id = String((res.output as { vocabulary_id?: string } | undefined)?.vocabulary_id ?? '')
      if (id) {
        vocabCache = { keyHash, model, termsHash, vocabularyId: id }
        onSaved?.(vocabCache)
        return id
      }
    } catch (err) {
      console.warn('bailian hotword sync skipped:', err instanceof Error ? err.message : String(err))
    }
    return undefined
  })().finally(() => {
    vocabInFlight = null
  })
  return vocabInFlight
}
