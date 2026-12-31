// v0.6.0 拍题 / 截图多模态 OCR + 高中数理化生 LaTeX 公式识别直传页
import { useEffect, useState } from 'preact/hooks'
import type { OcrStemDelivery, OcrStemResult } from '../../../shared/lan-types'
import type { FormulaOutputFormat, SubjectMode } from '../../../shared/speech-engine'
import { Button, Icon, useToast } from '../ui'

const SUBJECT_OPTIONS: Array<{ value: SubjectMode; label: string }> = [
  { value: 'auto', label: '智能识别学科' },
  { value: 'math', label: '数学（函数/导数/矩阵/几何）' },
  { value: 'physics', label: '物理（力学/电磁/上下标/单位）' },
  { value: 'chemistry', label: '化学（方程式/离子/有机基团）' },
  { value: 'biology', label: '生物（基因型/遗传比/分子术语）' },
  { value: 'daily', label: '通用中英文图文' }
]

const FORMAT_OPTIONS: Array<{ value: FormulaOutputFormat; label: string }> = [
  { value: 'markdown', label: 'Markdown + LaTeX 公式 ($...$ / $$...$$)' },
  { value: 'latex', label: '纯 LaTeX 源码' },
  { value: 'unicode', label: '易读 Unicode 学科文本 (x² / v₀ / ⇌)' }
]

export function OcrStem({
  version,
  onOpenModels
}: {
  version: number
  onOpenModels: () => void
}) {
  const toast = useToast()
  const [subject, setSubject] = useState<SubjectMode>('auto')
  const [format, setFormat] = useState<FormulaOutputFormat>('markdown')
  const [delivery, setDelivery] = useState<OcrStemDelivery>('clipboard')
  const [hint, setHint] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<OcrStemResult | null>(null)
  const [editText, setEditText] = useState('')
  const [dragActive, setDragActive] = useState(false)

  useEffect(() => {
    void window.rea.ocrGetLastResult().then((r) => {
      if (r) {
        setResult(r)
        if (r.text) setEditText(r.text)
      }
    })
  }, [version])

  useEffect(() => {
    window.rea.onOcrResultChanged((r) => {
      setResult(r)
      if (r?.text) setEditText(r.text)
    })
  }, [])

  const applyResult = (r: OcrStemResult | null) => {
    if (!r) return
    setResult(r)
    if (r.ok && r.text) {
      setEditText(r.text)
      toast(
        r.deliveryStatus === 'pasted'
          ? '已提取题干与公式并直接输入目标窗口'
          : r.deliveryStatus === 'copied'
            ? '已提取题干与公式并复制到剪贴板'
            : '题干与公式提取完成'
      )
    } else if (r.error) {
      toast(r.error)
    }
  }

  const recognizeFromClipboard = async () => {
    setBusy(true)
    try {
      const res = await window.rea.ocrRecognize({
        fromClipboard: true,
        subject,
        format,
        delivery,
        customPromptHint: hint.trim() || undefined
      })
      applyResult(res)
    } finally {
      setBusy(false)
    }
  }

  const pickImageAndRecognize = async () => {
    setBusy(true)
    try {
      const res = await window.rea.ocrPickAndRecognize({ subject, format, delivery })
      applyResult(res)
    } finally {
      setBusy(false)
    }
  }

  const recognizeDroppedFile = async (file: File) => {
    setBusy(true)
    try {
      const paths = window.rea.resolveDroppedFilePaths([file])
      if (paths[0]) {
        const res = await window.rea.ocrRecognize({
          imagePath: paths[0],
          subject,
          format,
          delivery,
          customPromptHint: hint.trim() || undefined
        })
        applyResult(res)
        return
      }
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result ?? ''))
        reader.onerror = () => reject(new Error('读取图片失败'))
        reader.readAsDataURL(file)
      })
      const res = await window.rea.ocrRecognize({
        imageDataUrl: dataUrl,
        subject,
        format,
        delivery,
        customPromptHint: hint.trim() || undefined
      })
      applyResult(res)
    } finally {
      setBusy(false)
    }
  }

  const copyOutput = async () => {
    if (!editText.trim()) return
    await window.rea.copyText(editText)
    toast('已复制题干与公式到剪贴板')
  }

  const pasteToTarget = async () => {
    if (!editText.trim()) return
    const res = await window.rea.speechConfirmPaste(editText)
    toast(res.message)
  }

  return (
    <div class="page">
      <header class="page-head">
        <div>
          <h1 class="page-title">拍题 / 截图识公式</h1>
          <p class="page-sub">
            提取试卷拍题或电脑截图中的题干与数理化生 LaTeX 公式（绝不擅自解题），自动复用百炼 Qwen-VL / 硅基流动 / Groq 多模态密钥，支持手机拍题一键直传电脑光标处。
          </p>
        </div>
        <div class="page-actions">
          <Button variant="outline" size="sm" onClick={onOpenModels}>
            <Icon name="model" size={15} />
            <span>模型配置</span>
          </Button>
          <Button variant="secondary" size="sm" loading={busy} onClick={() => void pickImageAndRecognize()}>
            <Icon name="upload" size={15} />
            <span>选择题目图片</span>
          </Button>
          <Button variant="primary" size="sm" loading={busy} onClick={() => void recognizeFromClipboard()}>
            <Icon name="sparkle" size={15} />
            <span>识别当前剪贴板截图</span>
          </Button>
        </div>
      </header>

      <div
        class="card"
        style={{
          padding: '16px',
          marginBottom: '14px',
          border: dragActive ? '1.5px dashed var(--accent, #346bff)' : undefined
        }}
        onDragOver={(e) => {
          if (e.dataTransfer?.types?.includes('Files')) {
            e.preventDefault()
            setDragActive(true)
          }
        }}
        onDragLeave={() => setDragActive(false)}
        onDrop={(e) => {
          e.preventDefault()
          setDragActive(false)
          const f = e.dataTransfer?.files?.[0]
          if (f) void recognizeDroppedFile(f)
        }}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '12px', alignItems: 'flex-end' }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', flex: '1 1 180px' }}>
            <span style={{ fontSize: '12px', opacity: 0.75 }}>学科语境</span>
            <select
              class="field select"
              value={subject}
              onChange={(e) => setSubject(e.currentTarget.value as SubjectMode)}
            >
              {SUBJECT_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>

          <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', flex: '1 1 220px' }}>
            <span style={{ fontSize: '12px', opacity: 0.75 }}>公式输出格式</span>
            <select
              class="field select"
              value={format}
              onChange={(e) => setFormat(e.currentTarget.value as FormulaOutputFormat)}
            >
              {FORMAT_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>

          <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', flex: '1 1 180px' }}>
            <span style={{ fontSize: '12px', opacity: 0.75 }}>识别完成后动作</span>
            <select
              class="field select"
              value={delivery}
              onChange={(e) => setDelivery(e.currentTarget.value as OcrStemDelivery)}
            >
              <option value="clipboard">自动复制到电脑剪贴板</option>
              <option value="paste">隐藏窗口并直接粘贴到目标输入框</option>
              <option value="preview_only">仅在下方编辑框预览</option>
            </select>
          </label>
        </div>

        <div style={{ marginTop: '10px', display: 'flex', gap: '10px', alignItems: 'center' }}>
          <input
            class="field"
            style={{ flex: 1 }}
            placeholder="可选补充提示（例如：只提取第 18 题第 (2) 问、忽略手写批注…）或直接将题目图片拖入此卡片"
            value={hint}
            onInput={(e) => setHint(e.currentTarget.value)}
          />
        </div>
      </div>

      {result && !result.ok && result.error && (
        <div class="card" style={{ padding: '12px 16px', marginBottom: '14px', color: 'var(--danger, #d93025)' }}>
          <b>识别未成功：</b>
          <span>{result.error}</span>
        </div>
      )}

      <div class="card" style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
          <div>
            <b>题干与公式结果（可自由编辑微调后再粘贴给 AI 提问）</b>
            {result?.ok && (
              <small style={{ display: 'block', opacity: 0.7 }}>
                引擎：{result.modelUsed || '多模态视觉'} · 耗时 {(result.elapsedMs / 1000).toFixed(1)}s
              </small>
            )}
          </div>
          <div style={{ display: 'flex', gap: '8px' }}>
            <Button variant="outline" size="sm" disabled={!editText.trim()} onClick={() => void copyOutput()}>
              <Icon name="copy" size={14} />
              <span>复制全文</span>
            </Button>
            <Button variant="primary" size="sm" disabled={!editText.trim()} onClick={() => void pasteToTarget()}>
              <Icon name="send" size={14} />
              <span>粘贴到目标窗口</span>
            </Button>
          </div>
        </div>

        <textarea
          class="field"
          rows={11}
          style={{ width: '100%', fontFamily: 'monospace', lineHeight: '1.55', resize: 'vertical' }}
          placeholder="在此显示提取出的题目正文与 LaTeX / Unicode 公式。你也可以在手机端 Saydra Link「互传 / 拍题」页拍照一键直传电脑！"
          value={editText}
          onInput={(e) => setEditText(e.currentTarget.value)}
        />
      </div>
    </div>
  )
}
