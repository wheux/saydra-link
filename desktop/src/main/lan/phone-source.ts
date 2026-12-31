// 手机麦克风音频会话状态机：
// - purpose='dictate'（Saydra 听写）：内存汇总 16 kHz PCM 供识别与尾段对齐，绝不写盘。
// - purpose='system_mic'（电脑通用麦克风）：支持 16k / 24k / 48kHz 宽频与 PCM16 / IMA-ADPCM 低延迟编码，绝不累积整段 PCM。
import type { AudioDspFlags, AudioEncoding, AudioPurpose, RefineMode } from '../../shared/lan-types'
import {
  AUDIO_FLAG_IMA_ADPCM,
  concatFloat32,
  decodeImaAdpcmToFloat32,
  pcm16LeToFloat32,
  resampleFloat32To16k,
  SUPPORTED_SAMPLE_RATES,
  TARGET_CHANNELS,
  TARGET_SAMPLE_RATE,
  type AudioStartMsg,
  type DecodedAudioFrame
} from './protocol'

const VOICE_RMS_THRESHOLD = 0.012
const MAX_SESSION_SAMPLES_16K = TARGET_SAMPLE_RATE * 15 * 60 // 听写模式最长 15 分钟内存上限（按 16kHz 计）

export interface FinishedPhoneAudio {
  sessionId: string
  deviceId?: string
  purpose: AudioPurpose
  refine: RefineMode
  sampleRate?: number
  encoding?: AudioEncoding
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
  deviceId?: string
  purpose: AudioPurpose
  refine: RefineMode
  encoding: AudioEncoding
  sampleRate: number
  channels: number
  dsp?: AudioDspFlags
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

  get currentDeviceId(): string | null {
    return this.active?.deviceId ?? null
  }

  get currentPurpose(): AudioPurpose | null {
    return this.active?.purpose ?? null
  }

  get currentSampleRate(): number {
    return this.active?.sampleRate ?? TARGET_SAMPLE_RATE
  }

  get currentEncoding(): AudioEncoding {
    return this.active?.encoding ?? 'pcm_s16le'
  }

  get currentDsp(): AudioDspFlags | undefined {
    return this.active?.dsp
  }

  get isRecording(): boolean {
    return this.active !== null
  }

  start(
    msg: AudioStartMsg,
    deviceId?: string
  ): { ok: true; purpose: AudioPurpose; sampleRate: number; encoding: AudioEncoding } | { ok: false; error: string } {
    if (this.active) {
      return { ok: false, error: '当前已有正在进行的手机录音会话' }
    }
    if (msg.encoding !== 'pcm_s16le' && msg.encoding !== 'ima_adpcm') {
      return { ok: false, error: `不支持的音频编码：${msg.encoding}（支持 pcm_s16le / ima_adpcm）` }
    }
    const isSupportedRate = (SUPPORTED_SAMPLE_RATES as readonly number[]).includes(msg.sampleRate)
    if (!isSupportedRate || msg.channels !== TARGET_CHANNELS) {
      return {
        ok: false,
        error: `不支持的采样参数：${msg.sampleRate}Hz / ${msg.channels}ch（支持 16000/24000/48000Hz · 1ch）`
      }
    }
    const purpose: AudioPurpose = msg.purpose === 'system_mic' ? 'system_mic' : 'dictate'
    const refine: RefineMode = purpose === 'dictate' && msg.refine === 'ai' ? 'ai' : 'raw'
    this.active = {
      sessionId: msg.sessionId,
      deviceId,
      purpose,
      refine,
      encoding: msg.encoding,
      sampleRate: msg.sampleRate,
      channels: msg.channels,
      dsp: msg.dsp,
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
    return { ok: true, purpose, sampleRate: msg.sampleRate, encoding: msg.encoding }
  }

  /**
   * 写入一帧解码后的音频数据，完成帧序校验、PCM16/ADPCM 解码与 Float32 转换。
   */
  pushFrame(
    frame: DecodedAudioFrame
  ): { samples: Float32Array; sampleRate: number; rms: number; purpose: AudioPurpose } | null {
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

    const isAdpcm = s.encoding === 'ima_adpcm' || (frame.flags & AUDIO_FLAG_IMA_ADPCM) !== 0
    const { samples, rms } = isAdpcm ? decodeImaAdpcmToFloat32(frame.pcmBytes) : pcm16LeToFloat32(frame.pcmBytes)
    if (samples.length === 0) return null

    if (s.purpose === 'dictate') {
      const pcm16k = s.sampleRate === TARGET_SAMPLE_RATE ? samples : resampleFloat32To16k(samples, s.sampleRate)
      if (s.totalSamples + pcm16k.length > MAX_SESSION_SAMPLES_16K) return null
      s.chunks.push(pcm16k)
      s.totalSamples += pcm16k.length
      const frameMs = (pcm16k.length / TARGET_SAMPLE_RATE) * 1000
      if (rms > VOICE_RMS_THRESHOLD) s.voicedMs += frameMs
      if (rms > s.peakRms) s.peakRms = rms
      return { samples: pcm16k, sampleRate: TARGET_SAMPLE_RATE, rms, purpose: s.purpose }
    }

    s.totalSamples += samples.length
    const frameMs = (samples.length / s.sampleRate) * 1000
    if (rms > VOICE_RMS_THRESHOLD) s.voicedMs += frameMs
    if (rms > s.peakRms) s.peakRms = rms
    return { samples, sampleRate: s.sampleRate, rms, purpose: s.purpose }
  }

  /**
   * 正常结束录音：听写模式合并内存 16kHz PCM；通用麦克风模式返回空 PCM 并立刻清理状态。
   */
  finish(sessionId: string, overrideRefine?: RefineMode): FinishedPhoneAudio | null {
    const s = this.active
    if (!s || s.sessionId !== sessionId) return null
    this.active = null
    const pcm = s.purpose === 'dictate' ? concatFloat32(s.chunks) : new Float32Array(0)
    s.chunks = []
    const refine: RefineMode =
      s.purpose === 'dictate' ? (overrideRefine === 'ai' || overrideRefine === 'raw' ? overrideRefine : s.refine) : 'raw'
    return {
      sessionId: s.sessionId,
      deviceId: s.deviceId,
      purpose: s.purpose,
      refine,
      sampleRate: s.purpose === 'dictate' ? TARGET_SAMPLE_RATE : s.sampleRate,
      encoding: s.encoding,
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
  abort(sessionId?: string): { sessionId: string; deviceId?: string; purpose: AudioPurpose } | null {
    const s = this.active
    if (!s) return null
    if (sessionId && s.sessionId !== sessionId) return null
    const result = { sessionId: s.sessionId, deviceId: s.deviceId, purpose: s.purpose }
    s.chunks = []
    this.active = null
    return result
  }
}
