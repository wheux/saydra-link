// 电脑通用麦克风（虚拟音频线播放端）AudioWorklet 处理器：
// 运行在独立高优先级音频线程中，接收 16 kHz Float32 PCM，通过环形抖动缓冲低延迟输出并支持毫秒级清空静音。
// 注：AudioWorkletProcessor / registerProcessor / sampleRate 声明复用自同目录 pcm-tap.worklet.ts。
export {}

const CAPACITY_MS = 400
const PREBUFFER_MS = 60
const MAX_LATENCY_MS = 180
const TRIM_TARGET_MS = 80

class VmicSinkProcessor extends AudioWorkletProcessor {
  private readonly capacity: number
  private readonly prebufferSamples: number
  private readonly maxLatencySamples: number
  private readonly trimTargetSamples: number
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
    const rate = typeof sampleRate === 'number' && sampleRate > 0 ? sampleRate : 16_000
    const msToSamples = (ms: number) => Math.max(1, Math.round((ms * rate) / 1000))
    this.capacity = msToSamples(CAPACITY_MS)
    this.prebufferSamples = msToSamples(PREBUFFER_MS)
    this.maxLatencySamples = msToSamples(MAX_LATENCY_MS)
    this.trimTargetSamples = msToSamples(TRIM_TARGET_MS)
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
      this.readIdx = (this.readIdx + drop) % this.capacity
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
      if (this.lastSample !== 0) {
        const fadeLen = Math.min(n, 32)
        for (let i = 0; i < fadeLen; i++) ch0[i] = this.lastSample * (1 - (i + 1) / fadeLen)
        for (let i = fadeLen; i < n; i++) ch0[i] = 0
        this.lastSample = 0
      } else {
        ch0.fill(0)
      }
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
        const fadeLen = Math.min(remain, 32)
        for (let i = 0; i < fadeLen; i++) ch0[avail + i] = this.lastSample * (1 - (i + 1) / fadeLen)
        for (let i = avail + fadeLen; i < n; i++) ch0[i] = 0
        this.lastSample = 0
      }
    }

    // 复制单声道信号到所有输出声道（兼容双声道虚拟音频线）
    for (let c = 1; c < out.length; c++) {
      out[c].set(ch0)
    }

    this.statsCounter += n
    const rate = typeof sampleRate === 'number' && sampleRate > 0 ? sampleRate : 16_000
    if (this.statsCounter >= rate / 4) {
      this.statsCounter = 0
      this.port.postMessage({
        type: 'stats',
        bufferMs: Math.round((this.count / rate) * 1000),
        underruns: this.underruns,
        overruns: this.overruns
      })
    }
    return true
  }
}

registerProcessor('vmic-sink', VmicSinkProcessor)
