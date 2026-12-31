import { useEffect, useRef, useState } from 'preact/hooks'
import { applySelfCorrection, cleanOralFillers, deduplicateStutter, normalizeProperNouns } from '../../../shared/speech-engine'
import { Button, useToast } from '../ui'
import './conversation.css'

const roles = ['要求', '背景', '限制', '验收', '问题']
type Part = { role: string; text: string }
type Draft = { parts: Part[]; goal: string; clean: boolean }
const empty: Draft = { parts: [], goal: '直接提问', clean: true }

function localPreview(d: Draft) {
  const lines = d.parts.map(p => ({
    role: p.role,
    text: d.clean ? normalizeProperNouns(applySelfCorrection(deduplicateStutter(cleanOralFillers(p.text)))) : p.text.trim()
  })).filter(p => p.text)
  if (!lines.length) return ''
  const heading = d.goal === '先讨论' ? '请先讨论可选方案和取舍，暂时不要执行。'
    : d.goal === '交给 Codex' ? '请按以下要求修改并验证，完成后说明改动和验证结果。' : ''
  return [heading, ...lines.map((p, i) => (lines.length > 1 ? (i + 1) + '. ' : '') +
    (p.role !== '要求' ? '【' + p.role + '】' : '') + p.text)].filter(Boolean).join('\n')
}

export function Conversation({ visible }: { visible: boolean }) {
  const toast = useToast()
  const [draft, setDraft] = useState<Draft>(empty)
  const [collect, setCollect] = useState(false)
  const [input, setInput] = useState('')
  const [role, setRole] = useState(roles[0])
  const [result, setResult] = useState<string | null>(null)
  const [savedPreview, savePreview] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [undo, setUndo] = useState<Draft | null>(null)
  const [original, setOriginal] = useState(false)
  const revision = useRef(0)
  const edit = (next: Draft) => {
    revision.current++
    setUndo(draft)
    setDraft(next)
    if (result !== null) savePreview(result)
    setResult(null)
  }
  const append = (text: string) => {
    if (!text.trim()) return
    revision.current++
    setDraft(old => ({ ...old, parts: [...old.parts, { role, text: text.trim() }] }))
    setUndo(null)
    if (result !== null) savePreview(result)
    setResult(null)
  }
  const receive = useRef(append)
  receive.current = text => {
    const command = text.trim().replace(/[。！!]+$/, '')
    if (command === '撤回上一段' && draft.parts.length) {
      edit({ ...draft, parts: draft.parts.slice(0, -1) })
      toast('已撤回上一段，可点撤销恢复')
    } else if (command === '暂停收集' || command === '结束收集') {
      setCollect(false)
    } else append(text)
  }
  useEffect(() => {
    if (!visible) { setCollect(false); return }
    if (!collect) return
    const off = window.rea.onDraftPart(t => receive.current(t))
    window.rea.setDraftMode(true)
    return () => { window.rea.setDraftMode(false); off() }
  }, [visible, collect])
  if (!visible) return null
  const local = localPreview(draft)
  const output = result ?? local
  const polish = async () => {
    const version = revision.current
    setBusy(true)
    try {
      const next = await window.rea.composeDraft(local)
      if (revision.current === version) { if (result !== null) savePreview(result); setResult(next) }
      else toast('原稿已更新，未覆盖新内容')
    } catch (e) { toast(e instanceof Error ? e.message : '整理失败，原稿已保留', 'err') }
    finally { setBusy(false) }
  }
  const move = (i: number, delta: number) => {
    const parts = draft.parts.slice()
    parts.splice(i + delta, 0, ...parts.splice(i, 1))
    edit({ ...draft, parts })
  }
  return <div class="page conversation">
    <header class="page-head">
      <div><h1 class="page-title">AI 对话</h1><p class="page-sub">分段口述，整理成一次完整提问。</p></div>
      <Button variant={collect ? 'accent' : 'primary'} onClick={() => setCollect(!collect)}>
        {collect ? '暂停收集' : '收集听写'}
      </Button>
    </header>
    <div class={'cv-note' + (collect ? ' live' : '')}>
      {collect ? '收集中 · 保持本窗口在前台，每次用听写快捷键说完一段，原文会自动加入。可单独说「撤回上一段」或「暂停收集」。'
        : '开启收集后，用听写快捷键逐段说。也可从手机发送文字到此页。退出程序前请复制草稿。'}
    </div>
    <div class="cv-columns">
      <section>
        <div class="cv-row"><strong>口述片段 · {draft.parts.length}</strong>
          <Button size="sm" disabled={!undo} onClick={() => { if (undo) { edit(undo); setUndo(null) } }}>撤销</Button>
          <Button size="sm" disabled={!draft.parts.length} onClick={() => { edit(empty); savePreview(null); setInput('') }}>清空</Button>
        </div>
        <div class="cv-row">{roles.map(r => <button class={role === r ? 'chosen' : ''} onClick={() => setRole(r)}>{r}</button>)}</div>
        <textarea aria-label="新增片段" rows={3} value={input} placeholder="写下想法，或粘贴补充材料…" onInput={e => setInput(e.currentTarget.value)} />
        <div class="cv-row">
          <Button size="sm" disabled={!input.trim()} onClick={() => { append(input); setInput('') }}>加入片段</Button>
          <Button size="sm" onClick={async () => {
            const last = await window.rea.speechGetLastResult()
            if (last?.rawText) append(last.rawText)
            else toast('还没有可用的识别记录')
          }}>加入最近原文</Button>
        </div>
        {draft.parts.map((p,i) => <div class="cv-part">
          <div class="cv-row">
            <strong>{String(i + 1).padStart(2,'0')} · {p.role}</strong>
            <button disabled={!i} onClick={() => move(i,-1)}>上移</button>
            <button disabled={i === draft.parts.length - 1} onClick={() => move(i,1)}>下移</button>
            <button onClick={() => edit({ ...draft, parts: draft.parts.filter((_,j) => i !== j) })}>移除</button>
          </div>
          <textarea aria-label={'编辑片段' + (i+1)} rows={2} value={p.text} onInput={e => {
            const text = e.currentTarget.value
            edit({ ...draft, parts: draft.parts.map((x,j) => i === j ? { ...x, text } : x) })
          }}/>
        </div>)}
      </section>
      <section>
        <div class="cv-row"><strong>发送前预览</strong><label><input type="checkbox" checked={draft.clean} onChange={() => edit({ ...draft, clean: !draft.clean })}/> 改口纠错</label></div>
        <div class="cv-row">{['直接提问','先讨论','交给 Codex'].map(g =>
          <button class={draft.goal === g ? 'chosen' : ''} onClick={() => edit({ ...draft, goal: g })}>{g}</button>)}</div>
        <textarea aria-label="最终指令" rows={11} value={output} placeholder="片段会按顺序汇总到这里，可直接编辑。" onInput={e => { revision.current++; setResult(e.currentTarget.value) }}/>
        <div class="cv-row">
          <Button variant="accent" disabled={!output.trim()} onClick={async () => { await window.rea.copyText(output); toast('已复制，可粘贴到对话框') }}>复制指令</Button>
          <Button disabled={!local} loading={busy} onClick={polish}>AI 整理</Button>
          <Button disabled={result === null} onClick={() => { revision.current++; savePreview(result); setResult(null) }}>还原预览</Button>
        </div>
        <p>AI 整理会将左侧片段的本地整理稿提交给已配置的润色模型。调整片段或模板会重建预览，保留上一版编辑结果。</p>
        {savedPreview !== null && <button onClick={() => {
          revision.current++
          setResult(savedPreview)
          savePreview(output)
        }}>切回上一版预览</button>}
        <button onClick={() => setOriginal(!original)}>{original ? '收起原文' : '对照原文'}</button>
        {original && <pre>{draft.parts.map(p => p.text).join('\n')}</pre>}
      </section>
    </div>
  </div>
}
