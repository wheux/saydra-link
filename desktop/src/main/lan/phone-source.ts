// 手机麦克风音频会话状态机：
// - purpose='dictate'（Saydra 听写）：内存汇总 16 kHz PCM 供识别与尾段对齐，绝不写盘。
// - purpose='system_mic'（电脑通用麦克风）：纯实时流直通，绝不累积整段 PCM，支持长时游戏/会议稳定零内存增长。
import type { AudioPurpose, RefineMode } from '../../shared/lan-types'
import {
  concatFloat32,
  pcm16LeToFloat32,
  TARGET_CHANNELS,
  TARGET_SAMPLE_RATE,
  type AudioStartMsg,
  type DecodedAudioFrame
} from './protocol'

const VOICE_RMS_THRESHOLD = 0.012
const MAX_SESSION_SAMPLES = TARGET_SAMPLE_RATE * 15 * 60 // 听写模式最长 15 分钟内存上限

export interface FinishedPhoneAudio {
  sessionId: string
  purpose: AudioPurpose
  refine: RefineMode
  pcm: Float32Array
  recordMs: number
  voicedMs: number
  peakRms: number
  receivedFrames: number
  droppedFrames: number
  duplicateFrames: number
  startedAt: number
}

interface ActiveAudioSession {
  sessionId: string
  purpose: AudioPurpose
  refine: RefineMode
  sampleRate: number
  channels: number
  startedAt: number
  expectedSeq: number
  receivedFrames: number
  droppedFrames: number
  duplicateFrames: number
  totalSamples: number
  voicedMs: number
  peakRms: number
  chunks: Float32Array[]
}

export class PhoneAudioSessionManager {
  private active: ActiveAudioSession | null = null

  get currentSessionId(): string | null {
    return this.active?.sessionId ?? null
  }

  get currentPurpose(): AudioPurpose | null {
    return this.active?.purpose ?? null
  }

  get isRecording(): boolean {
    return this.active !== null
  }

  start(msg: AudioStartMsg): { ok: true; purpose: AudioPurpose } | { ok: false; error: string } {
    if (this.active) {
      return { ok: false, error: '当前已有正在进行的手机录音会话' }
    }
    if (msg.encoding !== 'pcm_s16le') {
      return { ok: false, error: `不支持的音频编码：${msg.encoding}（需要 pcm_s16le）` }
    }
    if (msg.sampleRate !== TARGET_SAMPLE_RATE || msg.channels !== TARGET_CHANNELS) {
      return {
        ok: false,
        error: `不支持的采样参数：${msg.sampleRate}Hz / ${msg.channels}ch（需要 16000Hz / 1ch）`
      }
    }
    const purpose: AudioPurpose = msg.purpose === 'system_mic' ? 'system_mic' : 'dictate'
    // 电脑通用麦克风只传声音，固定 'raw'；手机麦克风默认 'raw' 原样输出，显式 'ai' 才润色
    const refine: RefineMode = purpose === 'dictate' && msg.refine === 'ai' ? 'ai' : 'raw'
    this.active = {
      sessionId: msg.sessionId,
      purpose,
      refine,
      sampleRate: msg.sampleRate,
      channels: msg.channels,
      startedAt: Date.now(),
      expectedSeq: 0,
      receivedFrames: 0,
      droppedFrames: 0,
      duplicateFrames: 0,
      totalSamples: 0,
      voicedMs: 0,
      peakRms: 0,
      chunks: []
    }
    return { ok: true, purpose }
  }

  /**
   * 写入一帧解码后的音频数据，完成帧序校验与 Float32 转换。
   * 返回转换后的 Float32Array、音量 RMS 与当前会话用途；若帧非法/乱序/重复则返回 null。
   */
  pushFrame(frame: DecodedAudioFrame): { samples: Float32Array; rms: number; purpose: AudioPurpose } | null {
    const s = this.active
    if (!s || s.sessionId !== frame.sessionId) return null

    if (frame.seq < s.expectedSeq) {
      s.duplicateFrames++
      return null
    }
    if (frame.seq > s.expectedSeq) {
      s.droppedFrames += frame.seq - s.expectedSeq
    }
    s.expectedSeq = frame.seq + 1
    s.receivedFrames++

    const { samples, rms } = pcm16LeToFloat32(frame.pcmBytes)
    if (s.purpose === 'dictate') {
      if (s.totalSamples + samples.length > MAX_SESSION_SAMPLES) return null
      s.chunks.push(samples)
    }
    s.totalSamples += samples.length
    const frameMs = (samples.length / s.sampleRate) * 1000
    if (rms > VOICE_RMS_THRESHOLD) s.voicedMs += frameMs
    if (rms > s.peakRms) s.peakRms = rms
    return { samples, rms, purpose: s.purpose }
  }

  /**
   * 正常结束录音：听写模式合并内存 PCM；通用麦克风模式返回空 PCM 并立刻清理状态。
   */
  finish(sessionId: string, overrideRefine?: RefineMode): FinishedPhoneAudio | null {
    const s = this.active
    if (!s || s.sessionId !== sessionId) return null
    this.active = null
    const pcm = s.purpose === 'dictate' ? concatFloat32(s.chunks) : new Float32Array(0)
    s.chunks = [] // 立刻释放分块引用
    const refine: RefineMode =
      s.purpose === 'dictate' ? (overrideRefine === 'ai' || overrideRefine === 'raw' ? overrideRefine : s.refine) : 'raw'
    return {
      sessionId: s.sessionId,
      purpose: s.purpose,
      refine,
      pcm,
      recordMs: Math.max(0, Date.now() - s.startedAt),
      voicedMs: Math.round(s.voicedMs),
      peakRms: Number(s.peakRms.toFixed(4)),
      receivedFrames: s.receivedFrames,
      droppedFrames: s.droppedFrames,
      duplicateFrames: s.duplicateFrames,
      startedAt: s.startedAt
    }
  }

  /**
   * 取消或断线中止：立刻丢弃全部内存音频缓冲。
   */
  abort(sessionId?: string): { sessionId: string; purpose: AudioPurpose } | null {
    const s = this.active
    if (!s) return null
    if (sessionId && s.sessionId !== sessionId) return null
    const result = { sessionId: s.sessionId, purpose: s.purpose }
    s.chunks = []
    this.active = null
    return result
  }
}
