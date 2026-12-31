// 词典页：保留原有「通用个人词典」，并扩展 v0.5.0「学科纠错规则（含冲突检测/JSON导入导出/双端同步/重置）」与「模型热词能力矩阵」。
import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import type { DictSource, DictWord } from '../../../shared/hub'
import type { ModelHotwordCapability } from '../../../shared/hotwords'
import { detectRuleConflicts, type SubjectDictRule, type SubjectMode } from '../../../shared/speech-engine'
import { DEFAULT_SUBJECT_SPEECH_CONFIG, type SubjectSpeechConfig } from '../../../shared/v050-types'
import { Button, Confirm, Icon, IconButton, Modal, Switch, Tabs, useToast } from '../ui'

type Category = 'all' | DictSource
type MainSection = 'general' | 'subject' | 'capabilities'
const SEARCH_DEBOUNCE_MS = 300

const SUBJECT_CHOICES: { value: SubjectMode | 'all'; label: string }[] = [
  { value: 'all', label: '全部学科' },
  { value: 'daily', label: '日常' },
  { value: 'math', label: '数学' },
  { value: 'physics', label: '物理' },
  { value: 'chemistry', label: '化学' },
  { value: 'biology', label: '生物' }
]

const splitForms = (text: string): string[] =>
  text
    .split(/[\n,，、;；]+/)
    .map((s) => s.trim())
    .filter(Boolean)

const EMPTY: Record<Category, string> = {
  all: 'Saydra 会记住您独特的名称和词汇，识别和润色时按词典里的写法输出。',
  auto: 'Saydra 会自动学习您改过的名称和词汇，并将其添加到您的个人词典中。',
  manual: '您可以手动将独特的名称和词汇添加到您的个人词典中。'
}

function WordModal({ open, word, onClose }: { open: boolean; word: DictWord | null; onClose: () => void }) {
  const toast = useToast()
  const [value, setValue] = useState('')
  const [heard, setHeard] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (!open) return
    setValue(word?.term ?? '')
    setHeard(word?.heardAs.join('、') ?? '')
    setError('')
    setTimeout(() => input.current?.focus(), 0)
  }, [open, word])

  const submit = async (e?: Event) => {
    e?.preventDefault()
    if (!value.trim()) return setError('请输入一个词')
    setSaving(true)
    const forms = splitForms(heard)
    const res = word ? await window.rea.dictUpdate(word.id, value, forms) : await window.rea.dictAdd(value, forms)
    setSaving(false)
    if (!res.ok) return setError(res.message)
    toast(res.message)
    onClose()
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={word ? '编辑词汇' : '添加到词典'}
      footer={
        <>
          {word && <Button onClick={onClose}>取消</Button>}
          <Button variant="primary" loading={saving} onClick={() => void submit()}>
            {word ? '保存' : '添加词汇'}
          </Button>
        </>
      }
    >
      <form onSubmit={submit}>
        <input
          ref={input}
          class={`field${error ? ' invalid' : ''}`}
          value={value}
          maxLength={60}
          placeholder={word ? '编辑词汇' : '添加新词'}
          onKeyDown={(e) => e.key === 'Enter' && !e.isComposing && void submit(e)}
          onInput={(e) => {
            setValue(e.currentTarget.value)
            setError('')
          }}
        />
        {error && <p class="field-error">{error}</p>}
        <label class="field-label" for="dict-heard">
          常被识别成（可选）
        </label>
        <input
          id="dict-heard"
          class="field"
          value={heard}
          placeholder="例如：开花、开化"
          onInput={(e) => setHeard(e.currentTarget.value)}
          onKeyDown={(e) => e.key === 'Enter' && !e.isComposing && void submit(e)}
        />
        <p class="field-hint">识别结果里出现这些写法时，直接换成上面的词。多个用「、」分隔。</p>
      </form>
    </Modal>
  )
}

function SubjectRuleModal({
  open,
  rule,
  onClose,
  onSave
}: {
  open: boolean
  rule: SubjectDictRule | null
  onClose: () => void
  onSave: (next: SubjectDictRule) => void
}) {
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [subjects, setSubjects] = useState<SubjectMode[]>(['math'])
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [priority, setPriority] = useState(20)
  const [enabled, setEnabled] = useState(true)

  useEffect(() => {
    if (!open) return
    setFrom(rule?.from ?? '')
    setTo(rule?.to ?? '')
    setSubjects(rule?.subjects ? [...rule.subjects] : ['math'])
    setCaseSensitive(Boolean(rule?.caseSensitive))
    setPriority(rule?.priority ?? 20)
    setEnabled(rule ? rule.enabled : true)
  }, [open, rule])

  const toggleSubj = (s: SubjectMode | 'all') => {
    if (s === 'all') return setSubjects([])
    setSubjects((prev) => {
      const has = prev.includes(s)
      const next = has ? prev.filter((x) => x !== s) : [...prev, s]
      return next
    })
  }

  const submit = () => {
    if (!from.trim() || !to.trim()) return
    onSave({
      id: rule?.id ?? `rule-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      from: from.trim(),
      to: to.trim(),
      subjects,
      caseSensitive,
      enabled,
      priority: Number.isFinite(priority) ? priority : 20
    })
    onClose()
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={rule ? '编辑学科纠错规则' : '新增学科纠错规则'}
      footer={
        <>
          <Button onClick={onClose}>取消</Button>
          <Button variant="primary" onClick={submit}>保存规则</Button>
        </>
      }
    >
      <div class="v05-form">
        <div>
          <label class="field-label">原始识别词</label>
          <input class="field" value={from} placeholder="例如：艾克斯 / 阿尔法" onInput={(e) => setFrom(e.currentTarget.value)} />
        </div>
        <div>
          <label class="field-label">正确替换词</label>
          <input class="field" value={to} placeholder="例如：x / α" onInput={(e) => setTo(e.currentTarget.value)} />
        </div>
        <div>
          <label class="field-label">适用学科（仅在所选学科生效，不破坏日常输入）</label>
          <div class="v05-tags">
            {SUBJECT_CHOICES.map((c) => (
              <button
                type="button"
                key={c.value}
                class={`v05-chip${(c.value === 'all' ? subjects.length === 0 : subjects.includes(c.value)) ? ' on' : ''}`}
                onClick={() => toggleSubj(c.value)}
              >
                {c.label}
              </button>
            ))}
          </div>
        </div>
        <div class="v05-row">
          <span>区分大小写</span>
          <Switch label="区分大小写" checked={caseSensitive} onChange={setCaseSensitive} />
        </div>
        <div class="v05-row">
          <span>替换优先级（数值越大越先执行）</span>
          <input
            class="field small"
            type="number"
            value={priority}
            onInput={(e) => setPriority(Number(e.currentTarget.value) || 0)}
          />
        </div>
      </div>
    </Modal>
  )
}

export function Dictionary({ version }: { version: number }) {
  const toast = useToast()
  const [section, setSection] = useState<MainSection>('general')
  const [category, setCategory] = useState<Category>('all')
  const [query, setQuery] = useState('')
  const [debounced, setDebounced] = useState('')
  const [words, setWords] = useState<DictWord[] | null>(null)
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [editing, setEditing] = useState<DictWord | null | undefined>(undefined)
  const [deleting, setDeleting] = useState<DictWord[] | null>(null)

  const [speechCfg, setSpeechCfg] = useState<SubjectSpeechConfig | null>(null)
  const [ruleQuery, setRuleQuery] = useState('')
  const [editingRule, setEditingRule] = useState<SubjectDictRule | null | undefined>(undefined)
  const [caps, setCaps] = useState<ModelHotwordCapability[]>([])

  useEffect(() => {
    const id = setTimeout(() => setDebounced(query), SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(id)
  }, [query])

  useEffect(() => {
    void window.rea.dictList(debounced, category === 'all' ? null : category).then((list) => {
      setWords(list)
      setSelected((s) => new Set([...s].filter((id) => list.some((w) => w.id === id))))
    })
  }, [debounced, category, version])

  useEffect(() => {
    void window.rea.speechGetConfig().then(setSpeechCfg)
    void window.rea.speechListHotwordCapabilities().then(setCaps)
  }, [version])

  const rules = speechCfg?.subjectDictRules ?? []
  const conflicts = useMemo(() => detectRuleConflicts(rules), [rules])
  const filteredRules = useMemo(() => {
    const q = ruleQuery.trim().toLowerCase()
    if (!q) return rules
    return rules.filter((r) => r.from.toLowerCase().includes(q) || r.to.toLowerCase().includes(q))
  }, [rules, ruleQuery])

  const saveRules = async (nextRules: SubjectDictRule[], tip?: string) => {
    const next = await window.rea.speechSaveConfig({ subjectDictRules: nextRules })
    setSpeechCfg(next)
    if (tip) toast(tip)
  }

  const toggle = (id: number) =>
    setSelected((s) => {
      const next = new Set(s)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  const all = words ?? []
  const allSelected = all.length > 0 && selected.size === all.length

  const importCsv = async () => {
    const res = await window.rea.dictImport()
    if (res.message) toast(res.message, res.ok ? 'ok' : 'err')
  }
  const confirmDelete = async () => {
    if (!deleting) return
    const n = await window.rea.dictDelete(deleting.map((w) => w.id))
    toast(deleting.length === 1 ? `'${deleting[0].term}' 已删除` : `已删除 ${n} 个词`)
    setSelected(new Set())
    setDeleting(null)
  }

  return (
    <div class="page list-page">
      <div class="page-head">
        <h1 class="page-title">词典与热词</h1>
        <div class="page-actions">
          {section === 'general' && (
            <>
              <Button variant="outline" onClick={importCsv} data-tip="使用一列的 CSV 文件，每行一个词。">
                <Icon name="upload" />
                导入 CSV
              </Button>
              <Button variant="primary" onClick={() => setEditing(null)}>
                <Icon name="add" />
                新词
              </Button>
            </>
          )}
          {section === 'subject' && (
            <>
              <Button
                variant="outline"
                size="sm"
                onClick={async () => {
                  const res = await window.rea.speechImportDictJson()
                  if (res.message) toast(res.message, res.ok ? 'ok' : 'err')
                  setSpeechCfg(await window.rea.speechGetConfig())
                }}
              >
                导入 JSON
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={async () => {
                  const res = await window.rea.speechExportDictJson()
                  if (res.message) toast(res.message, res.ok ? 'ok' : 'err')
                }}
              >
                导出 JSON
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={async () => {
                  const res = await window.rea.speechSyncDictToPhone()
                  toast(res.message, res.ok ? 'ok' : 'err')
                }}
              >
                同步到手机
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => void saveRules([...DEFAULT_SUBJECT_SPEECH_CONFIG.subjectDictRules], '已重置默认学科规则')}
              >
                重置默认
              </Button>
              <Button variant="primary" size="sm" onClick={() => setEditingRule(null)}>
                <Icon name="add" size={14} />
                新增规则
              </Button>
            </>
          )}
        </div>
      </div>

      <div class="dict-toolbar">
        <Tabs<MainSection>
          value={section}
          onChange={setSection}
          tabs={[
            { value: 'general', label: '通用个人词典' },
            { value: 'subject', label: `学科纠错规则 (${rules.length})` },
            { value: 'capabilities', label: '模型热词能力表' }
          ]}
        />
      </div>

      {section === 'general' && (
        <>
          {selected.size > 0 ? (
            <div class="selection-bar">
              <label class="checkbox">
                <input type="checkbox" checked={allSelected} onChange={() => setSelected(allSelected ? new Set() : new Set(all.map((w) => w.id)))} />
                全选
              </label>
              <span>已选择 {selected.size} 个词</span>
              <span class="spacer" />
              <Button variant="ghost" onClick={() => setSelected(new Set())}>清除选择</Button>
              <Button variant="danger" onClick={() => setDeleting(all.filter((w) => selected.has(w.id)))}>
                <Icon name="delete" />
                删除
              </Button>
            </div>
          ) : (
            <div class="dict-toolbar">
              <Tabs
                value={category}
                onChange={setCategory}
                tabs={[
                  { value: 'all', label: '所有' },
                  { value: 'auto', label: '自动添加' },
                  { value: 'manual', label: '手动添加' }
                ]}
              />
              <label class="search">
                <Icon name="search" />
                <input value={query} placeholder="搜索" onInput={(e) => setQuery(e.currentTarget.value)} />
                {query && <IconButton icon="close" label="清除" size={14} onClick={() => setQuery('')} />}
              </label>
            </div>
          )}

          <div class="list-scroll">
            {words && !words.length ? (
              <div class="empty">
                <b>{debounced ? '未找到与您的搜索匹配的词。' : '还没有词汇'}</b>
                {!debounced && <span>{EMPTY[category]}</span>}
              </div>
            ) : (
              <div class="word-grid">
                {all.map((w) => (
                  <div class={`word${selected.has(w.id) ? ' selected' : ''}${selected.size ? ' selecting' : ''}`} key={w.id}>
                    <label class="word-check" aria-label={`选择 ${w.term}`}>
                      <input type="checkbox" checked={selected.has(w.id)} onChange={() => toggle(w.id)} />
                    </label>
                    <span class="word-main">
                      <span class="word-term" title={w.term}>{w.term}</span>
                      {w.heardAs.length > 0 && (
                        <span class="word-heard" title={`常被识别成：${w.heardAs.join('、')}`}>
                          替换 {w.heardAs.join('、')}
                        </span>
                      )}
                    </span>
                    {w.source === 'auto' && (
                      <span class="word-auto" data-tip="由 Saydra 自动添加">
                        <Icon name="sparkle" size={14} />
                      </span>
                    )}
                    <span class="word-actions">
                      <IconButton icon="edit" label="编辑" size={14} onClick={() => setEditing(w)} />
                      <IconButton icon="delete" label="删除" size={14} onClick={() => setDeleting([w])} />
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}

      {section === 'subject' && (
        <div class="list-scroll">
          <div class="dict-toolbar">
            <label class="search">
              <Icon name="search" />
              <input value={ruleQuery} placeholder="搜索原始识别词或目标写法" onInput={(e) => setRuleQuery(e.currentTarget.value)} />
            </label>
          </div>
          {conflicts.length > 0 && (
            <div class="v05-banner warn">
              检测到 {conflicts.length} 处规则冲突：{conflicts.map((c) => c.reason).join('；')}
            </div>
          )}
          <div class="clip-list">
            {filteredRules.map((r) => (
              <div class="clip-item" key={r.id}>
                <Switch
                  label="启用规则"
                  checked={r.enabled}
                  onChange={(v) => void saveRules(rules.map((x) => (x.id === r.id ? { ...x, enabled: v } : x)))}
                />
                <div class="clip-body">
                  <div class="clip-top">
                    <b>{r.from}</b>
                    <span>→</span>
                    <b>{r.to}</b>
                    <span class="v05-pill kind-text">{r.subjects.length ? r.subjects.join(', ') : '全部学科'}</span>
                    <span class="clip-meta">优先级 {r.priority} · {r.caseSensitive ? '区分大小写' : '忽略大小写'}</span>
                  </div>
                </div>
                <div class="clip-actions">
                  <IconButton icon="edit" label="编辑" size={14} onClick={() => setEditingRule(r)} />
                  <IconButton
                    icon="delete"
                    label="删除"
                    size={14}
                    onClick={() => void saveRules(rules.filter((x) => x.id !== r.id), '规则已删除')}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {section === 'capabilities' && (
        <div class="list-scroll">
          <div class="v05-banner info">
            多层热词系统：第一层 ASR 识别热词 + 第二层大模型动态上下文词典 + 第三层本地确定性纠错。不支持第一层热词的模型会明确标示限制，绝不伪造支持状态。
          </div>
          <div class="cap-table-wrap">
            <table class="cap-table">
              <thead>
                <tr>
                  <th>模型 / 引擎</th>
                  <th>支持热词</th>
                  <th>热词类型</th>
                  <th>最大词数</th>
                  <th>上下文长度</th>
                  <th>动态更新</th>
                  <th>离线运行</th>
                  <th>说明</th>
                </tr>
              </thead>
              <tbody>
                {caps.map((c) => (
                  <tr key={c.id}>
                    <td><b>{c.name}</b></td>
                    <td>{c.supported ? '支持' : '不支持'}</td>
                    <td>{c.kind}</td>
                    <td>{c.maxTerms || '-'}</td>
                    <td>{c.maxChars || '-'}</td>
                    <td>{c.supportsDynamicUpdate ? '支持' : '不支持'}</td>
                    <td>{c.supportsOffline ? '支持' : '需联网'}</td>
                    <td>{c.note}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <WordModal open={editing !== undefined} word={editing ?? null} onClose={() => setEditing(undefined)} />
      <SubjectRuleModal
        open={editingRule !== undefined}
        rule={editingRule ?? null}
        onClose={() => setEditingRule(undefined)}
        onSave={(nextRule) => {
          const exists = rules.some((x) => x.id === nextRule.id)
          const nextList = exists ? rules.map((x) => (x.id === nextRule.id ? nextRule : x)) : [nextRule, ...rules]
          void saveRules(nextList, exists ? '规则已更新' : '规则已添加')
        }}
      />
      <Confirm
        open={deleting !== null}
        title={deleting?.length === 1 ? '删除词汇？' : `删除 ${deleting?.length ?? 0} 个词？`}
        description={deleting?.length === 1 ? `'${deleting[0].term}' 将被永久删除，无法恢复。` : '所选的词将被永久删除，无法恢复。'}
        confirmText="删除"
        onConfirm={confirmDelete}
        onClose={() => setDeleting(null)}
      />
    </div>
  )
}
