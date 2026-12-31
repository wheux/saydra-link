// 局域网三模式互联二进制音频帧编解码、PCM 转换、内存 WAV 封装与幂等缓存（无 Electron 依赖，可直接单测）
import type { AudioPurpose, PhoneMode, RefineMode, TransferSource, TransferStatus } from '../../shared/lan-types'
import type { FormulaOutputFormat, SpeechProcessMode, SubjectDictRule, SubjectMode } from '../../shared/speech-engine'

export const PROTOCOL_VERSION = 1
export const AUDIO_MAGIC = 0x534c // "SL"
export const AUDIO_HEADER_BYTES = 24
export const TARGET_SAMPLE_RATE = 16_000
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
  encoding: 'pcm_s16le'
  sampleRate: number
  channels: number
  frameMs?: number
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

export type ClientControlMsg =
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

// ---------- 二进制音频帧编解码 ----------

export interface DecodedAudioFrame {
  version: number
  flags: number
  sessionId: string
  seq: number
  pcmBytes: Buffer
}

export function encodeAudioFrame(sessionId: string, seq: number, pcmBytes: Buffer, flags = 0): Buffer {
  if (pcmBytes.length % 2 !== 0) throw new Error('PCM 16-bit 字节长度必须为偶数')
  const out = Buffer.allocUnsafe(AUDIO_HEADER_BYTES + pcmBytes.length)
  out.writeUInt16BE(AUDIO_MAGIC, 0)
  out.writeUInt8(PROTOCOL_VERSION, 2)
  out.writeUInt8(flags, 3)
  uuidToBytes(sessionId).copy(out, 4)
  out.writeUInt32BE(seq >>> 0, 20)
  pcmBytes.copy(out, AUDIO_HEADER_BYTES)
  return out
}

export function decodeAudioFrame(raw: Buffer): DecodedAudioFrame | null {
  if (raw.length < AUDIO_HEADER_BYTES) return null
  if (raw.readUInt16BE(0) !== AUDIO_MAGIC) return null
  const version = raw.readUInt8(2)
  if (version !== PROTOCOL_VERSION) return null
  const flags = raw.readUInt8(3)
  const payloadLen = raw.length - AUDIO_HEADER_BYTES
  if (payloadLen <= 0 || payloadLen % 2 !== 0) return null
  const sessionId = bytesToUuid(raw, 4)
  const seq = raw.readUInt32BE(20)
  const pcmBytes = raw.subarray(AUDIO_HEADER_BYTES)
  return { version, flags, sessionId, seq, pcmBytes }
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
