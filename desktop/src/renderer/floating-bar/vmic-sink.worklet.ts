// 电脑通用麦克风（虚拟音频线播放端）AudioWorklet 处理器：
// - 支持 16kHz / 24kHz / 48kHz 宽频 AudioContext
// - 软高水位（130ms）微幅线性插值追帧吸收双端时钟漂移
// - 硬高水位（180ms）执行 4ms 交叉淡化（Crossfade）消除跳针爆音
// - 短暂网络抖动欠载执行平滑平方衰减 PLC，停止/flush 毫秒级清零静音
export {}

const CAPACITY_MS = 400
const PREBUFFER_MS = 55
const SOFT_HIGH_MS = 130
const MAX_LATENCY_MS = 180
const TRIM_TARGET_MS = 80
const CROSSFADE_MS = 4

class VmicSinkProcessor extends AudioWorkletProcessor {
  private readonly rate: number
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
  private muted = false
  private underruns = 0
  private overruns = 0
  private lastSample = 0
  private statsCounter = 0

  constructor() {
    super()
    this.rate = typeof sampleRate === 'number' && sampleRate > 0 ? sampleRate : 16_000
    const msToSamples = (ms: number) => Math.max(1, Math.round((ms * this.rate) / 1000))
    this.capacity = msToSamples(CAPACITY_MS)
    this.prebufferSamples = msToSamples(PREBUFFER_MS)
    this.softHighSamples = msToSamples(SOFT_HIGH_MS)
    this.maxLatencySamples = msToSamples(MAX_LATENCY_MS)
    this.trimTargetSamples = msToSamples(TRIM_TARGET_MS)
    this.crossfadeSamples = msToSamples(CROSSFADE_MS)
    this.ring = new Float32Array(this.capacity)

    this.port.onmessage = (e: MessageEvent<Float32Array | { cmd: string; muted?: boolean }>) => {
      const data = e.data
      if (data instanceof Float32Array) {
        this.enqueue(data)
        return
      }
      if (data && typeof data === 'object') {
        if (data.cmd === 'flush') {
          this.flush()
          this.port.postMessage({ type: 'flushed' })
        } else if (data.cmd === 'mute') {
          this.muted = Boolean(data.muted)
        }
      }
    }
  }

  private enqueue(chunk: Float32Array): void {
    const n = chunk.length
    if (!n) return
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
    if (this.count > this.maxLatencySamples) {
      const drop = this.count - this.trimTargetSamples
      const oldReadIdx = this.readIdx
      const newReadIdx = (this.readIdx + drop) % this.capacity
      const xfade = Math.min(this.crossfadeSamples, this.trimTargetSamples, drop)
      for (let k = 0; k < xfade; k++) {
        const alpha = (k + 1) / (xfade + 1)
        const oldS = this.ring[(oldReadIdx + k) % this.capacity]
        const newPos = (newReadIdx + k) % this.capacity
        this.ring[newPos] = oldS * (1 - alpha) + this.ring[newPos] * alpha
      }
      this.readIdx = newReadIdx
      this.count -= drop
      this.overruns++
    }
    if (!this.primed && this.count >= this.prebufferSamples) {
      this.primed = true
    }
  }

  private flush(): void {
    this.readIdx = 0
    this.writeIdx = 0
    this.count = 0
    this.primed = false
    this.lastSample = 0
    this.ring.fill(0)
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const out = outputs[0]
    if (!out || !out.length) return true
    const ch0 = out[0]
    const n = ch0.length

    if (!this.primed || this.count === 0) {
      if (this.primed && this.count === 0) {
        this.underruns++
        this.primed = false
      }
      if (this.lastSample !== 0 && !this.muted) {
        const fadeLen = Math.min(n, Math.max(32, this.crossfadeSamples))
        for (let i = 0; i < fadeLen; i++) {
          const decay = 1 - (i + 1) / fadeLen
          ch0[i] = this.lastSample * decay * decay
        }
        for (let i = fadeLen; i < n; i++) ch0[i] = 0
        this.lastSample = 0
      } else {
        ch0.fill(0)
        this.lastSample = 0
      }
    } else if (this.count > this.softHighSamples && this.count >= n + 1 && n >= 16) {
      for (let i = 0; i < n; i++) {
        const pos = (i * n) / (n - 1)
        const idx0 = Math.min(n - 1, Math.floor(pos))
        const frac = pos - idx0
        const s0 = this.ring[(this.readIdx + idx0) % this.capacity]
        const s1 = this.ring[(this.readIdx + idx0 + 1) % this.capacity]
        ch0[i] = this.muted ? 0 : s0 + (s1 - s0) * frac
      }
      this.readIdx = (this.readIdx + n + 1) % this.capacity
      this.count -= n + 1
      this.lastSample = ch0[n - 1]
    } else {
      const avail = Math.min(n, this.count)
      for (let i = 0; i < avail; i++) {
        const s = this.ring[this.readIdx]
        this.readIdx = (this.readIdx + 1) % this.capacity
        ch0[i] = this.muted ? 0 : s
      }
      this.count -= avail
      this.lastSample = avail > 0 ? ch0[avail - 1] : 0
      if (avail < n) {
        this.underruns++
        this.primed = false
        const remain = n - avail
        const fadeLen = Math.min(remain, Math.max(32, this.crossfadeSamples))
        for (let i = 0; i < fadeLen; i++) {
          const decay = 1 - (i + 1) / fadeLen
          ch0[avail + i] = this.lastSample * decay * decay
        }
        for (let i = avail + fadeLen; i < n; i++) ch0[i] = 0
        this.lastSample = 0
      }
    }

    for (let c = 1; c < out.length; c++) {
      out[c].set(ch0)
    }

    this.statsCounter += n
    if (this.statsCounter >= this.rate / 4) {
      this.statsCounter = 0
      this.port.postMessage({
        type: 'stats',
        bufferMs: Math.round((this.count / this.rate) * 1000),
        underruns: this.underruns,
        overruns: this.overruns
      })
    }
    return true
  }
}

registerProcessor('vmic-sink', VmicSinkProcessor)
