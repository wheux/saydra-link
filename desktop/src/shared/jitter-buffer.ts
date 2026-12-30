// 低延迟环形抖动缓冲器（纯 TS，无 DOM 依赖，可供 AudioWorklet 与单元测试共用）：
// - 吸收局域网 40ms 音频块抖动（初始预缓冲 60ms）
// - 高水位超过 180ms 自动丢弃最老样本拉回 80ms，防止长时语音延迟漂移
// - 欠载或清空时立刻淡出/输出 0.0 纯静音，绝不残留尾音或电音

export interface JitterBufferOptions {
  sampleRate?: number
  capacityMs?: number
  prebufferMs?: number
  maxLatencyMs?: number
  trimTargetMs?: number
}

export interface JitterStats {
  bufferMs: number
  bufferedSamples: number
  underruns: number
  overruns: number
  primed: boolean
}

export class PcmJitterBuffer {
  private readonly sampleRate: number
  private readonly capacity: number
  private readonly prebufferSamples: number
  private readonly maxLatencySamples: number
  private readonly trimTargetSamples: number
  private readonly ring: Float32Array

  private readIdx = 0
  private writeIdx = 0
  private count = 0
  private primed = false
  private underruns = 0
  private overruns = 0
  private lastSample = 0

  constructor(opts: JitterBufferOptions = {}) {
    this.sampleRate = opts.sampleRate ?? 16_000
    const msToSamples = (ms: number) => Math.max(1, Math.round((ms * this.sampleRate) / 1000))
    this.capacity = msToSamples(opts.capacityMs ?? 400)
    this.prebufferSamples = msToSamples(opts.prebufferMs ?? 60)
    this.maxLatencySamples = msToSamples(opts.maxLatencyMs ?? 180)
    this.trimTargetSamples = msToSamples(opts.trimTargetMs ?? 80)
    this.ring = new Float32Array(this.capacity)
  }

  push(chunk: Float32Array): void {
    const n = chunk.length
    if (n === 0) return

    // 若新块本身大于容量，仅取最新尾部
    const startOffset = n > this.capacity ? n - this.capacity : 0
    for (let i = startOffset; i < n; i++) {
      this.ring[this.writeIdx] = chunk[i]
      this.writeIdx = (this.writeIdx + 1) % this.capacity
      if (this.count < this.capacity) {
        this.count++
      } else {
        this.readIdx = (this.readIdx + 1) % this.capacity
        this.overruns++
      }
    }

    // 高水位削峰：若积压超过 maxLatencySamples，丢弃最旧样本拉回 trimTargetSamples，确保低延迟
    if (this.count > this.maxLatencySamples) {
      const drop = this.count - this.trimTargetSamples
      this.readIdx = (this.readIdx + drop) % this.capacity
      this.count -= drop
      this.overruns++
    }

    if (!this.primed && this.count >= this.prebufferSamples) {
      this.primed = true
    }
  }

  pull(out: Float32Array, muted = false): void {
    const n = out.length
    if (!this.primed || this.count === 0) {
      if (this.primed && this.count === 0) {
        this.underruns++
        this.primed = false
      }
      // 欠载时从上一个样本快速线性淡出至 0.0，避免咔哒爆音
      if (this.lastSample !== 0) {
        const fadeLen = Math.min(n, 32)
        for (let i = 0; i < fadeLen; i++) {
          out[i] = this.lastSample * (1 - (i + 1) / fadeLen)
        }
        for (let i = fadeLen; i < n; i++) out[i] = 0
        this.lastSample = 0
      } else {
        out.fill(0)
      }
      return
    }

    const avail = Math.min(n, this.count)
    for (let i = 0; i < avail; i++) {
      const s = this.ring[this.readIdx]
      this.readIdx = (this.readIdx + 1) % this.capacity
      out[i] = muted ? 0 : s
    }
    this.count -= avail
    this.lastSample = avail > 0 ? out[avail - 1] : 0

    if (avail < n) {
      this.underruns++
      this.primed = false
      const remain = n - avail
      const fadeLen = Math.min(remain, 32)
      for (let i = 0; i < fadeLen; i++) {
        out[avail + i] = this.lastSample * (1 - (i + 1) / fadeLen)
      }
      for (let i = avail + fadeLen; i < n; i++) out[i] = 0
      this.lastSample = 0
    }
  }

  /**
   * 停止、切模式或断线时立刻清空残余音频，确保虚拟录音端立刻恢复纯静音。
   */
  clear(): void {
    this.readIdx = 0
    this.writeIdx = 0
    this.count = 0
    this.primed = false
    this.lastSample = 0
    this.ring.fill(0)
  }

  stats(): JitterStats {
    return {
      bufferMs: Math.round((this.count / this.sampleRate) * 1000),
      bufferedSamples: this.count,
      underruns: this.underruns,
      overruns: this.overruns,
      primed: this.primed
    }
  }
}
