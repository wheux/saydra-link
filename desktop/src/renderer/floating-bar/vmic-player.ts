// Windows 电脑通用麦克风（虚拟播放端点输出器）：
// 通过 Chromium 原生 AudioContext.setSinkId() 将手机 16 kHz PCM 精准路由到指定的虚拟音频线播放端（如 CABLE Input），
// 绝不修改 Windows 默认播放设备（游戏/系统声音仍走蓝牙耳机），停止或断线时立刻清空残余音频恢复静音。
import type { VirtualAudioDeviceInfo } from '../../shared/lan-types'
import sinkWorkletUrl from './vmic-sink.worklet?worker&url'

const TARGET_RATE = 16_000
const VIRTUAL_CABLE_RE = /(CABLE Input|CABLE Output|VB-Audio|Virtual Audio Cable|VoiceMeeter|BlackHole|Virtual Cable)/i

type AudioContextWithSinkId = AudioContext & {
  setSinkId?: (sinkId: string) => Promise<void>
}

export async function enumerateVirtualAudioDevices(): Promise<VirtualAudioDeviceInfo[]> {
  if (!navigator.mediaDevices?.enumerateDevices) return []
  const list = await navigator.mediaDevices.enumerateDevices().catch(() => [])
  return list
    .filter((d) => (d.kind === 'audiooutput' || d.kind === 'audioinput') && d.deviceId !== 'default' && d.deviceId !== 'communications')
    .map((d) => ({
      deviceId: d.deviceId,
      label: d.label || (d.kind === 'audiooutput' ? '未命名播放设备' : '未命名录音设备'),
      kind: d.kind as 'audiooutput' | 'audioinput',
      isVirtualCable: VIRTUAL_CABLE_RE.test(d.label || '')
    }))
}

export interface VmicPlayerStats {
  bufferMs: number
  underruns: number
  overruns: number
}

export function createVirtualMicPlayer(onStats: (stats: VmicPlayerStats) => void) {
  let ctx: AudioContextWithSinkId | null = null
  let workletReady: Promise<void> | null = null
  let node: AudioWorkletNode | null = null
  let activeSinkId = ''
  let active = false
  let muted = false

  async function ensureNode(sinkDeviceId: string): Promise<void> {
    if (!sinkDeviceId) throw new Error('尚未选择虚拟音频输出端（如 VB-CABLE 的 CABLE Input）')
    if (!ctx || ctx.state === 'closed') {
      ctx = new AudioContext({ sampleRate: TARGET_RATE, latencyHint: 'interactive' }) as AudioContextWithSinkId
      workletReady = ctx.audioWorklet.addModule(sinkWorkletUrl)
      activeSinkId = ''
      node = null
    }
    if (typeof ctx.setSinkId !== 'function') {
      throw new Error('当前音频运行环境不支持 setSinkId 指定输出端点')
    }
    if (activeSinkId !== sinkDeviceId) {
      await ctx.setSinkId(sinkDeviceId)
      activeSinkId = sinkDeviceId
    }
    if (!workletReady) workletReady = ctx.audioWorklet.addModule(sinkWorkletUrl)
    await workletReady

    if (!node) {
      node = new AudioWorkletNode(ctx, 'vmic-sink', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2]
      })
      node.port.onmessage = (e: MessageEvent<{ type?: string; bufferMs?: number; underruns?: number; overruns?: number }>) => {
        if (e.data?.type === 'stats') {
          onStats({
            bufferMs: e.data.bufferMs ?? 0,
            underruns: e.data.underruns ?? 0,
            overruns: e.data.overruns ?? 0
          })
        }
      }
      node.connect(ctx.destination)
    }
    node.port.postMessage({ cmd: 'mute', muted })
    if (ctx.state === 'suspended') {
      await ctx.resume()
    }
  }

  return {
    async start(sinkDeviceId: string, initialMuted = false): Promise<{ ok: true } | { ok: false; error: string }> {
      muted = initialMuted
      try {
        await ensureNode(sinkDeviceId)
        node?.port.postMessage({ cmd: 'flush' })
        active = true
        return { ok: true }
      } catch (err) {
        active = false
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    },

    push(pcm: Float32Array): void {
      if (!active || !node) return
      node.port.postMessage(pcm)
    },

    setMuted(nextMuted: boolean): void {
      muted = nextMuted
      node?.port.postMessage({ cmd: 'mute', muted })
    },

    stop(): void {
      active = false
      try {
        node?.port.postMessage({ cmd: 'flush' })
      } catch {}
      onStats({ bufferMs: 0, underruns: 0, overruns: 0 })
      if (ctx && ctx.state === 'running') {
        void ctx.suspend().catch(() => {})
      }
    }
  }
}
