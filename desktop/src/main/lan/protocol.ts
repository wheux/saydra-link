// 局域网与 USB 互联二进制音频帧编解码（支持 16k/24k/48kHz 宽频 + PCM16 / IMA-ADPCM 4:1 低延迟抗弱网编码）、
// 抗混叠重采样、内存 WAV 封装与幂等缓存（无 Electron 依赖，可直接单测）
import type {
  AudioDspFlags,
  AudioEncoding,
  AudioPurpose,
  OcrStemDelivery,
  PhoneMode,
  RefineMode,
  TransferSource,
  TransferStatus
} from '../../shared/lan-types'
import type { FormulaOutputFormat, SpeechProcessMode, SubjectDictRule, SubjectMode } from '../../shared/speech-engine'

export const PROTOCOL_VERSION = 1
export const AUDIO_MAGIC = 0x534c // "SL"
export const AUDIO_HEADER_BYTES = 24
export const AUDIO_FLAG_IMA_ADPCM = 0x01
export const TARGET_SAMPLE_RATE = 16_000
export const SUPPORTED_SAMPLE_RATES = [16_000, 24_000, 48_000] as const
export const TARGET_CHANNELS = 1
export const TARGET_FRAME_MS = 40

// ---------- 控制消息协议类型 ----------

export interface AudioStartMsg {
  type: 'audio.start'
  sessionId: string
  triggerId?: string // 若由电脑快捷键远程触发，回传对应 triggerId 以便 10 态同步状态机精确绑定
  purpose?: AudioPurpose // 'dictate'（默认，Saydra 听写）或 'system_mic'（电脑通用麦克风，只传声音）
  refine?: RefineMode // 仅 purpose='dictate' 生效：'raw' 原样输出（默认）或 'ai' 大模型润色
  subject?: SubjectMode
  format?: FormulaOutputFormat
  processMode?: SpeechProcessMode
  encoding: AudioEncoding
  sampleRate: number
  channels: number
  frameMs?: number
  dsp?: AudioDspFlags
  startedAt?: number
}

export interface AudioEndMsg {
  type: 'audio.end'
  sessionId: string
  refine?: RefineMode // 允许结束时同步当前选择（默认沿用 audio.start 或 'raw'）
  subject?: SubjectMode
  format?: FormulaOutputFormat
  processMode?: SpeechProcessMode
  totalFrames?: number
  totalSamples?: number
  clientStoppedAt?: number
}

export interface AudioCancelMsg {
  type: 'audio.cancel'
  sessionId: string
  reason?: string
}

export interface TextSendMsg {
  type: 'text.send'
  msgId: string
  text: string
  refine?: RefineMode // 'raw' 原样输出（默认）或 'ai' 大模型润色，失败降级输出原文
  subject?: SubjectMode
  format?: FormulaOutputFormat
  processMode?: SpeechProcessMode
  createdAt?: number
}

export interface ModeStateMsg {
  type: 'mode.state'
  mode: PhoneMode
}

export interface PingMsg {
  type: 'ping'
  ts?: number
}

export interface TransferTextMsg {
  type: 'transfer.text'
  id: string
  text: string
  source?: TransferSource
  forceResend?: boolean
  createdAt?: number
}

export interface RemoteAckMsg {
  type: 'remote.ack'
  triggerId: string
  action: 'start' | 'stop' | 'cancel'
  ok: boolean
  reason?: string
  detail?: string
}

export interface DictSyncMsg {
  type: 'dict.sync'
  rules: SubjectDictRule[]
  updatedAt?: number
}

export interface TransferProgressMsg {
  type: 'transfer.progress'
  id: string
  status: TransferStatus
  transferredBytes?: number
  totalBytes?: number
  error?: string
}

export interface OcrRecognizeMsg {
  type: 'ocr.recognize'
  reqId: string
  imageDataUrl: string
  subject?: SubjectMode
  format?: FormulaOutputFormat
  delivery?: OcrStemDelivery
  customPromptHint?: string
}

export interface VoiceControl { type: 'voice.control'; id: string; action: string; session: string; token: string }
export type ClientControlMsg =
  | { type:'study.query';id:string;source:string;peek:string;check:string }
  | VoiceControl
  | AudioStartMsg
  | AudioEndMsg
  | AudioCancelMsg
  | TextSendMsg
  | ModeStateMsg
  | PingMsg
  | TransferTextMsg
  | TransferProgressMsg
  | DictSyncMsg
  | RemoteAckMsg
  | OcrRecognizeMsg

export interface AudioResultPayload {
  type: 'audio.result'
  sessionId: string
  purpose?: AudioPurpose
  status: 'pasted' | 'manual_copy' | 'empty' | 'cancelled' | 'aborted' | 'error' | 'stopped'
  text?: string
  refined?: boolean
  refineFallback?: string | null
  reason?: string | null
  timings?: {
    firstCaptionMs?: number | null
    stopToFinalMs?: number | null
  }
}

export interface TextAckPayload {
  type: 'text.ack'
  msgId: string
  status: 'pasted' | 'manual_copy' | 'rejected' | 'error'
  text?: string
  refined?: boolean
  refineFallback?: string | null
  reason?: string | null
}

// ---------- UUID <-> 16 字节转换 ----------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function uuidToBytes(uuid: string): Buffer {
  if (!UUID_RE.test(uuid)) throw new Error(`无效 UUID: ${uuid}`)
  return Buffer.from(uuid.replace(/-/g, ''), 'hex')
}

export function bytesToUuid(buf: Buffer, offset = 0): string {
  const hex = buf.subarray(offset, offset + 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

// ---------- 二进制音频帧编解码（兼容 PCM16LE 与独立帧头 IMA-ADPCM） ----------

export interface DecodedAudioFrame {
  version: number
  flags: number
  sessionId: string
  seq: number
  pcmBytes: Buffer
}

export function encodeAudioFrame(sessionId: string, seq: number, payloadBytes: Buffer, flags = 0): Buffer {
  const isAdpcm = (flags & AUDIO_FLAG_IMA_ADPCM) !== 0
  if (!isAdpcm && payloadBytes.length % 2 !== 0) {
    throw new Error('PCM 16-bit 字节长度必须为偶数')
  }
  if (isAdpcm && payloadBytes.length < 5) {
    throw new Error('IMA-ADPCM 帧载荷至少需要 5 字节（4 字节状态头 + 样本数据）')
  }
  const out = Buffer.allocUnsafe(AUDIO_HEADER_BYTES + payloadBytes.length)
  out.writeUInt16BE(AUDIO_MAGIC, 0)
  out.writeUInt8(PROTOCOL_VERSION, 2)
  out.writeUInt8(flags, 3)
  uuidToBytes(sessionId).copy(out, 4)
  out.writeUInt32BE(seq >>> 0, 20)
  payloadBytes.copy(out, AUDIO_HEADER_BYTES)
  return out
}

export function decodeAudioFrame(raw: Buffer): DecodedAudioFrame | null {
  if (raw.length < AUDIO_HEADER_BYTES) return null
  if (raw.readUInt16BE(0) !== AUDIO_MAGIC) return null
  const version = raw.readUInt8(2)
  if (version !== PROTOCOL_VERSION) return null
  const flags = raw.readUInt8(3)
  const payloadLen = raw.length - AUDIO_HEADER_BYTES
  const isAdpcm = (flags & AUDIO_FLAG_IMA_ADPCM) !== 0
  if (payloadLen <= 0) return null
  if (!isAdpcm && payloadLen % 2 !== 0) return null
  if (isAdpcm && payloadLen < 5) return null
  const sessionId = bytesToUuid(raw, 4)
  const seq = raw.readUInt32BE(20)
  const pcmBytes = raw.subarray(AUDIO_HEADER_BYTES)
  return { version, flags, sessionId, seq, pcmBytes }
}

// ---------- IMA-ADPCM 4:1 无状态跨包低延迟编解码器（每帧自包含预测头，丢包不串帧） ----------

const IMA_INDEX_TABLE = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8] as const
const IMA_STEP_TABLE = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107,
  118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963,
  1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894,
  6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794,
  32767
] as const

/**
 * 将一帧 16-bit PCM LE 编码为独立自同步 IMA-ADPCM 块：
 * Header (4B): [predictor: int16LE, stepIndex: uint8, oddTailFlag: uint8]
 * Body: 每字节打包 2 个 4-bit 样本（低 4 位在前，高 4 位在后）。
 */
export function encodeImaAdpcmFrame(pcm16Le: Buffer, initialStepIndex = 0): Buffer {
  const sampleCount = Math.floor(pcm16Le.length / 2)
  if (sampleCount <= 0) throw new Error('IMA-ADPCM 输入样本不能为空')
  const firstSample = pcm16Le.readInt16LE(0)
  let predictor = firstSample
  let stepIndex = Math.max(0, Math.min(88, initialStepIndex))
  const remaining = sampleCount - 1
  const bodyBytes = Math.ceil(remaining / 2)
  const out = Buffer.allocUnsafe(4 + Math.max(1, bodyBytes))
  out.writeInt16LE(predictor, 0)
  out.writeUInt8(stepIndex, 2)
  out.writeUInt8(remaining & 1, 3)
  if (remaining === 0) {
    out.writeUInt8(0, 4)
    return out
  }

  let bytePos = 4
  let lowNibble = -1
  for (let i = 1; i < sampleCount; i++) {
    const sample = pcm16Le.readInt16LE(i * 2)
    const step = IMA_STEP_TABLE[stepIndex]
    let diff = sample - predictor
    let nibble = 0
    if (diff < 0) {
      nibble = 8
      diff = -diff
    }
    let vpdiff = step >> 3
    if (diff >= step) {
      nibble |= 4
      diff -= step
      vpdiff += step
    }
    if (diff >= step >> 1) {
      nibble |= 2
      diff -= step >> 1
      vpdiff += step >> 1
    }
    if (diff >= step >> 2) {
      nibble |= 1
      vpdiff += step >> 2
    }

    if (nibble & 8) predictor -= vpdiff
    else predictor += vpdiff
    if (predictor > 32767) predictor = 32767
    else if (predictor < -32768) predictor = -32768

    stepIndex += IMA_INDEX_TABLE[nibble]
    if (stepIndex < 0) stepIndex = 0
    else if (stepIndex > 88) stepIndex = 88

    if (lowNibble < 0) {
      lowNibble = nibble & 0x0f
    } else {
      out[bytePos++] = lowNibble | ((nibble & 0x0f) << 4)
      lowNibble = -1
    }
  }
  if (lowNibble >= 0) {
    out[bytePos++] = lowNibble
  }
  return out.subarray(0, bytePos)
}

export function decodeImaAdpcmToFloat32(adpcmBytes: Buffer): { samples: Float32Array; rms: number } {
  if (adpcmBytes.length < 4) return { samples: new Float32Array(0), rms: 0 }
  let predictor = adpcmBytes.readInt16LE(0)
  let stepIndex = Math.max(0, Math.min(88, adpcmBytes.readUInt8(2)))
  const hasOddTail = (adpcmBytes.readUInt8(3) & 1) === 1
  const dataBytes = adpcmBytes.length - 4
  const remaining = dataBytes === 0 ? 0 : dataBytes * 2 - (hasOddTail ? 1 : 0)
  const totalSamples = 1 + Math.max(0, remaining)
  const samples = new Float32Array(totalSamples)

  const firstF = predictor / 32768
  samples[0] = firstF
  let energy = firstF * firstF
  let outIdx = 1

  for (let b = 4; b < adpcmBytes.length && outIdx < totalSamples; b++) {
    const packed = adpcmBytes[b]
    for (let shift = 0; shift <= 4 && outIdx < totalSamples; shift += 4) {
      const nibble = (packed >> shift) & 0x0f
      const step = IMA_STEP_TABLE[stepIndex]
      let vpdiff = step >> 3
      if (nibble & 4) vpdiff += step
      if (nibble & 2) vpdiff += step >> 1
      if (nibble & 1) vpdiff += step >> 2
      if (nibble & 8) predictor -= vpdiff
      else predictor += vpdiff
      if (predictor > 32767) predictor = 32767
      else if (predictor < -32768) predictor = -32768

      stepIndex += IMA_INDEX_TABLE[nibble]
      if (stepIndex < 0) stepIndex = 0
      else if (stepIndex > 88) stepIndex = 88

      const v = predictor / 32768
      samples[outIdx++] = v
      energy += v * v
    }
  }
  const rms = totalSamples > 0 ? Math.sqrt(energy / totalSamples) : 0
  return { samples, rms }
}

// ---------- PCM 16-bit LE -> Float32 + RMS 计算 ----------

export function pcm16LeToFloat32(pcmBytes: Buffer): { samples: Float32Array; rms: number } {
  const count = Math.floor(pcmBytes.length / 2)
  const samples = new Float32Array(count)
  let energy = 0
  for (let i = 0; i < count; i++) {
    const v = pcmBytes.readInt16LE(i * 2) / 32768
    samples[i] = v
    energy += v * v
  }
  const rms = count > 0 ? Math.sqrt(energy / count) : 0
  return { samples, rms }
}

/**
 * 宽频音频抗混叠下采样至 16 kHz（供 48kHz / 24kHz 通用麦克风并行听写分流与 ASR 引擎统一使用）。
 */
export function resampleFloat32To16k(samples: Float32Array, srcRate: number): Float32Array {
  if (srcRate === TARGET_SAMPLE_RATE || samples.length === 0) return samples
  if (srcRate === 48_000) {
    // 3:1 精确抗混叠低通抽取（3-tap 三角平滑核 [0.25, 0.5, 0.25] 抑制 >8kHz 折叠混叠）
    const outLen = Math.floor(samples.length / 3)
    const out = new Float32Array(outLen)
    for (let i = 0; i < outLen; i++) {
      const center = i * 3 + 1
      const prev = samples[center - 1]
      const cur = samples[center]
      const next = center + 1 < samples.length ? samples[center + 1] : cur
      out[i] = 0.25 * prev + 0.5 * cur + 0.25 * next
    }
    return out
  }
  const ratio = srcRate / TARGET_SAMPLE_RATE
  const outLen = Math.max(1, Math.round(samples.length / ratio))
  const out = new Float32Array(outLen)
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio
    const idx = Math.floor(pos)
    const frac = pos - idx
    const s0 = samples[Math.min(idx, samples.length - 1)]
    const s1 = samples[Math.min(idx + 1, samples.length - 1)]
    out[i] = s0 + (s1 - s0) * frac
  }
  return out
}

export function concatFloat32(chunks: Float32Array[]): Float32Array {
  let total = 0
  for (const c of chunks) total += c.length
  const out = new Float32Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.length
  }
  return out
}

/**
 * 将 16 kHz Mono Float32 PCM 封装为内存 WAV（仅在用户显式启用云端识别服务时使用，绝不写盘）。
 */
export function encodeWav16kMono(samples: Float32Array, sampleRate = TARGET_SAMPLE_RATE): ArrayBuffer {
  const dataBytes = samples.length * 2
  const buf = Buffer.allocUnsafe(44 + dataBytes)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16) // PCM fmt chunk size
  buf.writeUInt16LE(1, 20) // PCM format
  buf.writeUInt16LE(1, 22) // mono
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28) // byteRate
  buf.writeUInt16LE(2, 32) // blockAlign
  buf.writeUInt16LE(16, 34) // bitsPerSample
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(dataBytes, 40)
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]))
    buf.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2)
  }
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
}

// ---------- LRU 幂等缓存（防重复结束消息 / 重试重复粘贴） ----------

export class IdempotencyCache<T> {
  private readonly map = new Map<string, T>()
  constructor(private readonly maxSize = 200) {}

  get(key: string): T | undefined {
    const val = this.map.get(key)
    if (val !== undefined) {
      this.map.delete(key)
      this.map.set(key, val)
    }
    return val
  }

  has(key: string): boolean {
    return this.map.has(key)
  }

  set(key: string, value: T): void {
    if (this.map.has(key)) this.map.delete(key)
    this.map.set(key, value)
    if (this.map.size > this.maxSize) {
      const oldest = this.map.keys().next().value
      if (oldest !== undefined) this.map.delete(oldest)
    }
  }
}
