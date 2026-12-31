// 阿里云百炼可扩展实时语音识别管理面板：
// - 支持 Qwen3-ASR Flash 实时（官方 Realtime 协议）、Fun-ASR 实时、Paraformer v2 自由切换
// - 显示模型能力说明、热词方式、备用识别模型、连接测试（含握手耗时）、实际语音识别测试（录 3 秒实测）与累计用量统计
import { useEffect, useState } from 'preact/hooks'
import type { AsrUsageStats, BailianAsrModel, BailianModelMeta, PublicSettings } from '../../../shared/types'
import { Button, useToast } from '../ui'
import { Row } from './Controls'
import { KeyField, type Save } from './ModelService'

const BAILIAN_KEYS_URL = 'https://bailian.console.aliyun.com/?tab=model#/api-key'

function fmtDuration(ms: number): string {
  const sec = Math.round(ms / 1000)
  if (sec < 60) return `${sec} 秒`
  return `${Math.floor(sec / 60)} 分 ${sec % 60} 秒`
}

/** 录制 3 秒 16kHz Mono Float32 PCM 用于真实百炼语音识别端到端测试 */
async function captureSamplePcm3s(): Promise<Float32Array> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, sampleRate: 16_000 } })
  const ctx = new AudioContext({ sampleRate: 16_000 })
  const src = ctx.createMediaStreamSource(stream)
  const proc = ctx.createScriptProcessor(4096, 1, 1)
  const chunks: Float32Array[] = []
  proc.onaudioprocess = (ev) => {
    chunks.push(new Float32Array(ev.inputBuffer.getChannelData(0)))
  }
  src.connect(proc)
  proc.connect(ctx.destination)
  await new Promise((r) => setTimeout(r, 3_000))
  proc.disconnect()
  src.disconnect()
  stream.getTracks().forEach((t) => t.stop())
  await ctx.close()
  const total = chunks.reduce((a, c) => a + c.length, 0)
  const merged = new Float32Array(total)
  let off = 0
  for (const c of chunks) {
    merged.set(c, off)
    off += c.length
  }
  return merged
}

export function BailianModelPanel({ s, save }: { s: PublicSettings; save: Save }) {
  const toast = useToast()
  const [models, setModels] = useState<BailianModelMeta[]>([])
  const [usage, setUsage] = useState<AsrUsageStats | null>(null)
  const [testingVoice, setTestingVoice] = useState(false)
  const [voiceResult, setVoiceResult] = useState<{ ok: boolean; message: string; transcript?: string } | null>(null)

  useEffect(() => {
    void window.rea.listBailianModels().then(setModels)
    void window.rea.getAsrUsageStats().then(setUsage)
  }, [s.bailianModel])

  const activeMeta = models.find((m) => m.id === s.bailianModel)

  const runLiveRecognizeTest = async () => {
    setTestingVoice(true)
    setVoiceResult(null)
    try {
      toast('请对着本机麦克风说话 3 秒进行实时识别实测…')
      const pcm = await captureSamplePcm3s()
      const res = await window.rea.testBailianRecognize(pcm, undefined, s.bailianModel)
      setVoiceResult({ ok: res.ok, message: res.message, transcript: res.transcript })
      setUsage(await window.rea.getAsrUsageStats())
      toast(res.message, res.ok ? 'ok' : 'err')
    } catch (err) {
      const msg = err instanceof Error ? err.message : '录音或识别测试失败'
      setVoiceResult({ ok: false, message: msg })
      toast(msg, 'err')
    } finally {
      setTestingVoice(false)
    }
  }

  return (
    <div class="inline-subcard">
      <Row title="识别模型" description={activeMeta?.description ?? '阿里云百炼实时流式语音识别模型'}>
        <select
          class="field select"
          value={s.bailianModel}
          onChange={(e) => void save({ bailianModel: e.currentTarget.value as BailianAsrModel }, '百炼识别模型已切换')}
        >
          {models.length ? (
            models.map((m) => (
              <option value={m.id} key={m.id}>
                {m.label}{m.recommended ? ' · 推荐' : ''}
              </option>
            ))
          ) : (
            <>
              <option value="qwen3-asr-flash-realtime">Qwen3-ASR Flash 实时（千问实时识别 · 推荐）</option>
              <option value="fun-asr-realtime">Fun-ASR 实时</option>
              <option value="paraformer-realtime-v2">Paraformer v2 实时</option>
            </>
          )}
        </select>
      </Row>

      {activeMeta && (
        <div class="v05-banner info">
          协议：<code>{activeMeta.protocol}</code> · 中英混说：{activeMeta.supportsMixedZhEn ? '支持' : '否'} · 标点：{activeMeta.supportsPunctuation ? '支持' : '否'} · 热词：{activeMeta.hotwordDesc}
        </div>
      )}

      <Row title="备用识别模型" description="主用百炼模型连接超时或报错时自动切换，防止丢字。">
        <select
          class="field select"
          value={s.bailianFallbackModel}
          onChange={(e) =>
            void save(
              { bailianFallbackModel: e.currentTarget.value as BailianAsrModel | 'local' | '' },
              '备用识别模型已保存'
            )
          }
        >
          <option value="local">本机 SenseVoice（离线兜底）</option>
          <option value="fun-asr-realtime">Fun-ASR 实时（云端备用）</option>
          <option value="paraformer-realtime-v2">Paraformer v2 实时（云端备用）</option>
          <option value="qwen3-asr-flash-realtime">Qwen3-ASR Flash 实时（云端备用）</option>
          <option value="">不设云端备用（仅本机兜底）</option>
        </select>
      </Row>

      <Row
        title="API key"
        description={
          <a class="link no-gap" onClick={() => void window.rea.openExternal(BAILIAN_KEYS_URL)}>
            去百炼申请 ↗（自动复用已有通义千问 / 百炼 Key，无需重复填写）
          </a>
        }
        top
      >
        <KeyField
          placeholder="粘贴百炼 API key"
          source={s.bailianKeySource}
          stateLabel={s.bailianReusesCustomKey ? '已复用通义千问 key' : undefined}
          saved={s.hasBailianKey}
          test={(k) => window.rea.testBailian(k, s.bailianModel)}
          onSaved={(k) => save({ bailianKey: k })}
          onClear={() => save({ bailianKey: '' }, '已清除阿里云百炼 key')}
        />
      </Row>

      <Row title="实际语音识别测试" description="录制 3 秒真实语音发送到所选百炼模型，验证转写文本、握手耗时与识别延迟。">
        <Button variant="outline" size="sm" loading={testingVoice} disabled={!s.hasBailianKey} onClick={() => void runLiveRecognizeTest()}>
          {testingVoice ? '正在录音并识别（3秒）…' : '录制 3 秒实测识别'}
        </Button>
      </Row>

      {voiceResult && (
        <div class={`v05-banner ${voiceResult.ok ? 'info' : 'warn'}`}>
          <b>{voiceResult.message}</b>
          {voiceResult.transcript && <div>识别结果：{voiceResult.transcript}</div>}
        </div>
      )}

      {usage && (
        <div class="v05-row">
          <span class="clip-meta">
            累计识别 {usage.totalSessions} 次 · 累计时长 {fmtDuration(usage.totalAudioMs)}
            {usage.lastConnectMs !== null ? ` · 最近连接 ${usage.lastConnectMs} ms` : ''}
            {usage.lastRecognizeMs !== null ? ` · 最近识别 ${usage.lastRecognizeMs} ms` : ''}
            {usage.lastError ? ` · 最近异常：${usage.lastError}` : ''}
          </span>
          <Button
            variant="ghost"
            size="sm"
            onClick={async () => {
              setUsage(await window.rea.resetAsrUsageStats())
              toast('已清零本地用量统计')
            }}
          >
            重置统计
          </Button>
        </div>
      )}
    </div>
  )
}
