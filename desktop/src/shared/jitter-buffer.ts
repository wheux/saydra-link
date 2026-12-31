// 低延迟抗抖动环形缓冲器（纯 TS，无 DOM 依赖，可供 AudioWorklet 与单元测试共用）：
// - 支持 16kHz / 24kHz / 48kHz 动态采样率（初始预缓冲默认 50~60ms）
// - 软高水位（softHighMs，默认 130ms）启用微幅线性插值追帧，平滑吸收双端晶振时钟漂移
// - 硬高水位（maxLatencyMs，默认 180ms）削峰时执行 4ms 线性交叉淡化（Crossfade），彻底消除硬跳针爆音
// - 短暂网络抖动欠载时执行平滑指数衰减 PLC（丢包隐藏），停止/clear() 时立刻归零纯静音

export interface JitterBufferOptions {
  sampleRate?: number
  capacityMs?: number
  prebufferMs?: number
  softHighMs?: number
  maxLatencyMs?: number
  trimTargetMs?: number
  crossfadeMs?: number
}

export interface JitterStats {
  bufferMs: number
  bufferedSamples: number
  underruns: number
  overruns: number
  softPulls: number
  primed: boolean
}

export class PcmJitterBuffer {
  private readonly sampleRate: number
  private readonly capacity: number
  private readonly prebufferSamples: number
  private readonly softHighSamples: number
  private readonly maxLatencySamples: number
  private readonly trimTargetSamples: number
  private readonly crossfadeSamples: number
  private readonly ring: Float32Array

  private readIdx = 0
  private writeIdx = 0
  private count = 0
  private primed = false
  private underruns = 0
  private overruns = 0
  private softPulls = 0
  private lastSample = 0

  constructor(opts: JitterBufferOptions = {}) {
    this.sampleRate = opts.sampleRate ?? 16_000
    const msToSamples = (ms: number) => Math.max(1, Math.round((ms * this.sampleRate) / 1000))
    this.capacity = msToSamples(opts.capacityMs ?? 400)
    this.prebufferSamples = msToSamples(opts.prebufferMs ?? 60)
    this.maxLatencySamples = msToSamples(opts.maxLatencyMs ?? 180)
    this.trimTargetSamples = msToSamples(opts.trimTargetMs ?? 80)
    this.softHighSamples = msToSamples(opts.softHighMs ?? Math.round(((opts.maxLatencyMs ?? 180) + (opts.trimTargetMs ?? 80)) / 2))
    this.crossfadeSamples = Math.min(msToSamples(opts.crossfadeMs ?? 4), Math.max(1, Math.floor(this.trimTargetSamples / 4)))
    this.ring = new Float32Array(this.capacity)
  }

  push(chunk: Float32Array): void {
    const n = chunk.length
    if (n === 0) return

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

    // 高水位削峰 + Crossfade 交叉淡化：消除相位突变造成的咔哒爆音
    if (this.count > this.maxLatencySamples) {
      const drop = this.count - this.trimTargetSamples
      const oldReadIdx = this.readIdx
      const newReadIdx = (this.readIdx + drop) % this.capacity
      const xfade = Math.min(this.crossfadeSamples, this.trimTargetSamples, drop)
      for (let k = 0; k < xfade; k++) {
        const alpha = (k + 1) / (xfade + 1)
        const oldSample = this.ring[(oldReadIdx + k) % this.capacity]
        const newPos = (newReadIdx + k) % this.capacity
        const newSample = this.ring[newPos]
        this.ring[newPos] = oldSample * (1 - alpha) + newSample * alpha
      }
      this.readIdx = newReadIdx
      this.count -= drop
      this.overruns++
    }

    if (!this.primed && this.count >= this.prebufferSamples) {
      this.primed = true
    }
  }

  pull(out: Float32Array, muted = false): void {
    const n = out.length
    if (n === 0) return

    if (!this.primed || this.count === 0) {
      if (this.primed && this.count === 0) {
        this.underruns++
        this.primed = false
      }
      // 短暂欠载 PLC 平滑衰减（约 4ms 丝滑落零，避免瞬断爆音）
      if (this.lastSample !== 0 && !muted) {
        const fadeLen = Math.min(n, Math.max(32, this.crossfadeSamples))
        for (let i = 0; i < fadeLen; i++) {
          const decay = 1 - (i + 1) / fadeLen
          out[i] = this.lastSample * decay * decay
        }
        for (let i = fadeLen; i < n; i++) out[i] = 0
        this.lastSample = 0
      } else {
        out.fill(0)
        this.lastSample = 0
      }
      return
    }

    // 软高水位时钟漂移微幅追帧：当积压超过 softHighSamples 且够多读 1 个样本时，将 (n+1) 个输入样本线性重采样为 n 个输出样本
    if (this.count > this.softHighSamples && this.count >= n + 1 && n >= 16) {
      for (let i = 0; i < n; i++) {
        const pos = (i * n) / (n - 1) // maps 0..(n-1) -> 0..n
        const idx0 = Math.min(n - 1, Math.floor(pos))
        const frac = pos - idx0
        const s0 = this.ring[(this.readIdx + idx0) % this.capacity]
        const s1 = this.ring[(this.readIdx + idx0 + 1) % this.capacity]
        out[i] = muted ? 0 : s0 + (s1 - s0) * frac
      }
      this.readIdx = (this.readIdx + n + 1) % this.capacity
      this.count -= n + 1
      this.softPulls++
      this.lastSample = out[n - 1]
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
      const fadeLen = Math.min(remain, Math.max(32, this.crossfadeSamples))
      for (let i = 0; i < fadeLen; i++) {
        const decay = 1 - (i + 1) / fadeLen
        out[avail + i] = this.lastSample * decay * decay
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
      softPulls: this.softPulls,
      primed: this.primed
    }
  }
}
