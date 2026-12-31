// 首页学科语音快切条 + 原文/本地转换/AI 纠错/最终输出四重对比预览卡
import { useEffect, useState } from 'preact/hooks'
import type { FormulaOutputFormat, SpeechProcessMode, SubjectMode } from '../../../shared/speech-engine'
import type { SpeechResultSnapshot, SubjectSpeechConfig } from '../../../shared/v050-types'
import { Button, Icon, Segmented, useToast } from '../ui'

const SUBJECTS: { value: SubjectMode; label: string }[] = [
  { value: 'auto', label: '智能' },
  { value: 'daily', label: '日常' },
  { value: 'math', label: '数学' },
  { value: 'physics', label: '物理' },
  { value: 'chemistry', label: '化学' },
  { value: 'biology', label: '生物' }
]

const FORMATS: { value: FormulaOutputFormat; label: string }[] = [
  { value: 'unicode', label: '普通文本' },
  { value: 'latex', label: 'LaTeX' },
  { value: 'markdown', label: 'Markdown' }
]

const PROCESS_MODES: { value: SpeechProcessMode; label: string }[] = [
  { value: 'raw', label: '原始识别' },
  { value: 'local_rules', label: '仅本地规则' },
  { value: 'hybrid_ai', label: '本地+AI纠错' },
  { value: 'ai_polish', label: 'AI纠错+润色' }
]

export function SubjectSpeechBar({ cloudRefine }: { cloudRefine?: boolean }) {
  const toast = useToast()
  const [cfg, setCfg] = useState<SubjectSpeechConfig | null>(null)
  const [snap, setSnap] = useState<SpeechResultSnapshot | null>(null)
  const [editText, setEditText] = useState('')
  const [rememberFrom, setRememberFrom] = useState('')
  const [rememberTo, setRememberTo] = useState('')
  const [showRemember, setShowRemember] = useState(false)
  const [retransforming, setRetransforming] = useState(false)

  useEffect(() => {
    void window.rea.speechGetConfig().then(setCfg)
    void window.rea.speechGetLastResult().then((s) => {
      setSnap(s)
      if (s) setEditText(s.finalText)
    })
    window.rea.onSpeechConfigChanged(setCfg)
    window.rea.onSpeechResultChanged((s) => {
      setSnap(s)
      if (s) setEditText(s.finalText)
    })
  }, [])

  if (!cfg) return null

  const localOnly = cfg.pipelineMode === 'local_only' || cfg.processMode === 'local_rules'
  const directAudio = cfg.pipelineMode === 'multimodal_direct' && cfg.directAudioEnabled
  const cloudOff = !localOnly && !directAudio && cfg.processMode !== 'raw' && cloudRefine === false

  const patch = async (p: Partial<SubjectSpeechConfig>) => {
    const next = await window.rea.speechSaveConfig(p)
    setCfg(next)
  }

  const retransform = async (useAi: boolean) => {
    if (!snap) return
    setRetransforming(true)
    try {
      const next = await window.rea.speechRetransform({
        rawText: snap.rawText,
        subject: cfg.subjectMode,
        format: cfg.formulaFormat,
        useAi
      })
      setSnap(next)
      setEditText(next.finalText)
    } finally {
      setRetransforming(false)
    }
  }

  const confirmRemember = async () => {
    const from = rememberFrom.trim()
    const to = rememberTo.trim()
    if (!from || !to) return toast('请填写原识别词和正确替换词', 'err')
    await window.rea.speechRememberCorrection({
      from,
      to,
      subjects: cfg.subjectMode === 'auto' ? [] : [cfg.subjectMode],
      caseSensitive: false,
      enabled: true,
      priority: 30
    })
    setShowRemember(false)
    setRememberFrom('')
    setRememberTo('')
    toast(`已记住纠正：「${from}」→「${to}」`)
  }

  return (
    <div class="v05-card subject-bar">
      <div class="subject-bar-head">
        <span class="section-title">学科语音输入</span>
        <span class="subject-badge">
          {directAudio ? '多模态直出（音频直发）'
            : cfg.processMode === 'raw' ? '本机听写 · 原始识别'
            : localOnly || cloudOff ? '本机听写 · 本地整理'
            : '本机听写 · 本地整理 + AI'}
        </span>
        {cfg.confirmBeforePaste && <span class="v05-pill fav">确认后输入</span>}
      </div>

      <div class="subject-controls">
        <div class="subject-group">
          <span class="muted-label">学科</span>
          <Segmented<SubjectMode>
            value={cfg.subjectMode}
            options={SUBJECTS}
            onChange={(v) => void patch({ subjectMode: v })}
          />
        </div>
        <div class="subject-group">
          <span class="muted-label">公式格式</span>
          <Segmented<FormulaOutputFormat>
            value={cfg.formulaFormat}
            options={FORMATS}
            onChange={(v) => void patch({ formulaFormat: v })}
          />
        </div>
        <div class="subject-group">
          <span class="muted-label">处理方式</span>
          <Segmented<SpeechProcessMode>
            value={cfg.processMode}
            options={PROCESS_MODES}
            onChange={(v) => void patch({ processMode: v })}
          />
        </div>
      </div>

      {cloudOff && (
        <p class="clip-meta">本机录音的 AI 润色已关闭。可在「设置 → 模型服务」开启，手机听写单独设置。</p>
      )}

      {snap && (
        <div class="speech-compare">
          <div class="compare-head">
            <b>最近一次识别对比</b>
            <span class="clip-meta">
              判定学科：{snap.detectedSubject} · 格式：{snap.format} · 耗时 {snap.elapsedMs} ms
              {snap.aiFallbackReason ? ` · ${snap.aiFallbackReason}` : ''}
            </span>
          </div>

          <div class="compare-grid">
            <div class="compare-box">
              <span class="compare-label">原始识别</span>
              <p>{snap.rawText || '（空）'}</p>
            </div>
            <div class="compare-box">
              <span class="compare-label">本地规则转换</span>
              <p>{snap.localText || '（空）'}</p>
            </div>
            <div class="compare-box">
              <span class="compare-label">AI 纠错结果</span>
              <p>{snap.aiText ?? '（未调用 AI 或已回退本地）'}</p>
            </div>
          </div>

          <div class="compare-final">
            <span class="compare-label">最终输出（可直接编辑）</span>
            <textarea
              class="field compare-textarea"
              rows={2}
              value={editText}
              onInput={(e) => setEditText(e.currentTarget.value)}
            />
            <div class="compare-actions">
              <Button variant="ghost" size="sm" onClick={() => setEditText(snap.rawText)}>
                恢复原文
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={async () => {
                  await window.rea.copyText(editText)
                  toast('已复制最终文字')
                }}
              >
                <Icon name="copy" size={14} />
                复制
              </Button>
              <Button variant="outline" size="sm" loading={retransforming} onClick={() => void retransform(false)}>
                按当前学科本地重转
              </Button>
              <Button variant="outline" size="sm" loading={retransforming} onClick={() => void retransform(true)}>
                本地+AI 重转
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setRememberFrom(snap.rawText.slice(0, 20))
                  setRememberTo(editText.slice(0, 20))
                  setShowRemember((v) => !v)
                }}
              >
                记住此次纠正
              </Button>
              <span class="spacer" />
              <Button
                variant="primary"
                size="sm"
                onClick={async () => {
                  const res = await window.rea.speechConfirmPaste(editText)
                  toast(res.message, res.ok ? 'ok' : 'err')
                }}
              >
                {snap.pendingConfirm ? '确认并粘贴' : '重新粘贴'}
              </Button>
            </div>

            {showRemember && (
              <div class="remember-bar">
                <input
                  class="field"
                  value={rememberFrom}
                  placeholder="原识别词（如：艾克斯）"
                  onInput={(e) => setRememberFrom(e.currentTarget.value)}
                />
                <span>→</span>
                <input
                  class="field"
                  value={rememberTo}
                  placeholder="正确写法（如：x）"
                  onInput={(e) => setRememberTo(e.currentTarget.value)}
                />
                <Button variant="primary" size="sm" onClick={() => void confirmRemember()}>保存词典</Button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
