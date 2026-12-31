// 设置弹窗 → 「学科与智能语音」分组（三链路、个人风格、按应用规则、自定义学科提示词）
import { useEffect, useState } from 'preact/hooks'
import { DEFAULT_APP_STYLE_RULES, type AppStyleRule } from '../../../main/prompts'
import type { PersonalStyle, SubjectMode, VoicePipelineMode } from '../../../shared/speech-engine'
import type { SubjectSpeechConfig } from '../../../shared/v050-types'
import { Button, Segmented, Switch, useToast } from '../ui'
import { Row, Section } from './Controls'

const STYLES: { value: PersonalStyle; label: string }[] = [
  { value: 'raw_spoken', label: '保留原口语' },
  { value: 'light_clean', label: '轻度清理' },
  { value: 'natural', label: '自然流畅' },
  { value: 'concise', label: '简洁表达' },
  { value: 'formal', label: '正式书面' },
  { value: 'study_question', label: '学习提问' },
  { value: 'coding_task', label: '编程任务' }
]

const SUBJECT_LIST: { value: SubjectMode; label: string }[] = [
  { value: 'auto', label: '智能识别' },
  { value: 'daily', label: '日常' },
  { value: 'math', label: '数学' },
  { value: 'physics', label: '物理' },
  { value: 'chemistry', label: '化学' },
  { value: 'biology', label: '生物' }
]

export function SubjectSpeechSettings() {
  const toast = useToast()
  const [cfg, setCfg] = useState<SubjectSpeechConfig | null>(null)
  const [promptSubj, setPromptSubj] = useState<SubjectMode>('math')
  const [promptDraft, setPromptDraft] = useState('')
  const [newAppMatch, setNewAppMatch] = useState('')
  const [newAppLabel, setNewAppLabel] = useState('')
  const [newAppStyle, setNewAppStyle] = useState<PersonalStyle>('natural')
  const [newAppExtra, setNewAppExtra] = useState('')

  useEffect(() => {
    void window.rea.speechGetConfig().then((c) => {
      setCfg(c)
      setPromptDraft(c.customSubjectPrompts?.math ?? '')
    })
  }, [])

  if (!cfg) return null

  const update = async (patch: Partial<SubjectSpeechConfig>, msg?: string) => {
    const next = await window.rea.speechSaveConfig(patch)
    setCfg(next)
    if (msg) toast(msg)
  }

  const effectiveAppRules: readonly AppStyleRule[] = cfg.appStyleRules.length ? cfg.appStyleRules : DEFAULT_APP_STYLE_RULES

  const toggleAppRule = (id: string, enabled: boolean) => {
    const next = effectiveAppRules.map((r) => (r.id === id ? { ...r, enabled } : r))
    void update({ appStyleRules: next })
  }

  const addAppRule = () => {
    if (!newAppMatch.trim() || !newAppLabel.trim()) return toast('请填写应用名称和匹配关键字', 'err')
    const rule: AppStyleRule = {
      id: `app-${Date.now()}`,
      label: newAppLabel.trim(),
      appPattern: newAppMatch.trim(),
      style: newAppStyle,
      extraInstruction: newAppExtra.trim(),
      enabled: true
    }
    void update({ appStyleRules: [rule, ...effectiveAppRules] }, `已添加应用规则：${rule.label}`)
    setNewAppLabel('')
    setNewAppMatch('')
    setNewAppExtra('')
  }

  return (
    <Section icon="sparkle" title="学科与智能语音（v0.5.0）">
      <div class="v05-banner info">
        隐私说明：模式 A（完全本地）全程离线不联网；模式 B（混合识别）仅将待整理文本发送至您自行配置的大模型服务商，默认不上传录音音频；模式 C（多模态直出）需手动开启，开启后录音音频会直接发送至所选多模态服务商。电脑通用系统麦克风始终只传纯音频，不经过识别或 AI。
      </div>

      <Row title="识别与整理链路" description="默认推荐「混合识别」：本地 ASR + 本地学科规则 + 可选大模型纠错，断网或超时自动回退本地。" top>
        <Segmented<VoicePipelineMode>
          value={cfg.pipelineMode}
          options={[
            { value: 'local_only', label: 'A 完全本地' },
            { value: 'hybrid', label: 'B 混合识别' },
            { value: 'multimodal_direct', label: 'C 多模态直出' }
          ]}
          onChange={(v) => void update({ pipelineMode: v }, '语音处理链路已更新')}
        />
      </Row>

      {cfg.pipelineMode === 'multimodal_direct' && (
        <Row
          title="确认启用多模态音频直出"
          description="开启后音频将直接发往当前已配置的大模型接口（如支持 audio 的 Gemini / Qwen-Omni），失败自动回退本地规则。"
          top
        >
          <div class="v05-inline-inputs">
            <Switch
              label="确认启用音频直出"
              checked={cfg.directAudioEnabled}
              onChange={(v) => void update({ directAudioEnabled: v }, v ? '已开启多模态音频直出' : '已关闭多模态音频直出')}
            />
            <input
              class="field"
              value={cfg.directAudioModel}
              placeholder="可选：覆盖直出模型名（留空用当前主模型）"
              onBlur={(e) => void update({ directAudioModel: e.currentTarget.value.trim() })}
            />
          </div>
        </Row>
      )}

      <Row title="启动默认学科模式" description="主页可随时单手切换并记住上次使用的学科。">
        <select
          class="field"
          value={cfg.defaultSubjectMode}
          onChange={(e) => void update({ defaultSubjectMode: e.currentTarget.value as SubjectMode }, '默认学科已保存')}
        >
          {SUBJECT_LIST.map((s) => (
            <option value={s.value} key={s.value}>{s.label}</option>
          ))}
        </select>
      </Row>

      <Row title="个人表达风格" description="决定口语整理和 AI 润色的书面程度，始终保留您的原意，不添油加醋。" top>
        <select
          class="field"
          value={cfg.personalStyle}
          onChange={(e) => void update({ personalStyle: e.currentTarget.value as PersonalStyle }, '表达风格已更新')}
        >
          {STYLES.map((st) => (
            <option value={st.value} key={st.value}>{st.label}</option>
          ))}
        </select>
      </Row>

      <Row title="智能口语清理" description="删除「嗯、呃、就是说、那个」等无意义停顿词与口头禅。">
        <Switch label="智能口语清理" checked={cfg.enableOralCleanup} onChange={(v) => void update({ enableOralCleanup: v })} />
      </Row>
      <Row title="智能语义去重" description="去除结巴与连续重复，保护数学公式中的重复变量和数字。">
        <Switch label="智能语义去重" checked={cfg.enableDedup} onChange={(v) => void update({ enableDedup: v })} />
      </Row>
      <Row title="智能口误修正" description="识别「不对/算了还是」等主动改口，以最后说法为准；不篡改正常否定与推理。">
        <Switch label="智能口误修正" checked={cfg.enableSelfCorrection} onChange={(v) => void update({ enableSelfCorrection: v })} />
      </Row>
      <Row title="智能断句与编号列表排版" description="配合智能口语清理，合并因换气被拆开的短语。自动补问号，多项要求可排成编号列表。">
        <Switch label="自动排版" checked={cfg.enableAutoFormat} onChange={(v) => void update({ enableAutoFormat: v })} />
      </Row>
      <Row title="中英专有名词纠错" description="自动规范 ChatGPT、Codex、GitHub、Antigravity、LaTeX、Markdown 等常见大小写与误听。">
        <Switch label="专有名词纠错" checked={cfg.enableProperNouns} onChange={(v) => void update({ enableProperNouns: v })} />
      </Row>
      <Row title="确认后输入模式" description="开启后不再直接粘贴，而是先展示原文/本地/AI 对比，经您确认后再粘贴（绝不自动按 Enter）。">
        <Switch label="确认后输入" checked={cfg.confirmBeforePaste} onChange={(v) => void update({ confirmBeforePaste: v })} />
      </Row>
      <Row title="可选语音快捷指令" description="默认关闭防误触。开启后支持独立说「换行」「另起一段」「切换数学模式」「切换原文模式」等。">
        <Switch label="语音快捷指令" checked={cfg.enableVoiceCommands} onChange={(v) => void update({ enableVoiceCommands: v })} />
      </Row>

      <Row title="大模型请求超时（毫秒）" description="超时自动回退到本地规则结果，不阻塞输入。">
        <input
          class="field small"
          type="number"
          min={3000}
          max={60000}
          step={1000}
          value={cfg.aiTimeoutMs}
          onBlur={(e) => void update({ aiTimeoutMs: Math.max(3000, Number(e.currentTarget.value) || 15000) })}
        />
      </Row>

      <Row title="自定义学科提示词" description="仅在对应学科下生效，仍遵守「禁止解题、禁止编造、禁止篡改数字和否定词」安全边界。" top>
        <div class="v05-stack">
          <select
            class="field"
            value={promptSubj}
            onChange={(e) => {
              const s = e.currentTarget.value as SubjectMode
              setPromptSubj(s)
              setPromptDraft(cfg.customSubjectPrompts?.[s] ?? '')
            }}
          >
            {SUBJECT_LIST.map((s) => (
              <option value={s.value} key={s.value}>{s.label}</option>
            ))}
          </select>
          <textarea
            class="field"
            rows={2}
            value={promptDraft}
            placeholder="例如：遇到立体几何符号优先使用 ⊥ 与 ∥"
            onInput={(e) => setPromptDraft(e.currentTarget.value)}
            onBlur={() =>
              void update(
                { customSubjectPrompts: { ...cfg.customSubjectPrompts, [promptSubj]: promptDraft.trim() } },
                '自定义学科提示词已保存'
              )
            }
          />
        </div>
      </Row>

      <Row title="按前台应用自动切换表达规则" description="仅读取必要的应用进程名/标题关键字，不读取屏幕内容。" top>
        <div class="v05-stack">
          <div class="app-rules-list">
            {effectiveAppRules.map((r) => (
              <div class="app-rule-item" key={r.id}>
                <Switch label={r.label} checked={r.enabled} onChange={(v) => toggleAppRule(r.id, v)} />
                <div class="app-rule-info">
                  <b>{r.label}</b>
                  <span class="clip-meta">匹配：{r.appPattern} · 风格：{r.style}</span>
                </div>
              </div>
            ))}
          </div>
          <div class="v05-inline-inputs">
            <input class="field" value={newAppLabel} placeholder="应用名称（如 Notion）" onInput={(e) => setNewAppLabel(e.currentTarget.value)} />
            <input class="field" value={newAppMatch} placeholder="匹配正则（如 notion）" onInput={(e) => setNewAppMatch(e.currentTarget.value)} />
            <select class="field" value={newAppStyle} onChange={(e) => setNewAppStyle(e.currentTarget.value as PersonalStyle)}>
              {STYLES.map((st) => (
                <option value={st.value} key={st.value}>{st.label}</option>
              ))}
            </select>
          </div>
          <div class="v05-inline-inputs">
            <input
              class="field"
              value={newAppExtra}
              placeholder="附加排版说明（可选）"
              onInput={(e) => setNewAppExtra(e.currentTarget.value)}
            />
            <Button variant="outline" size="sm" onClick={addAppRule}>添加规则</Button>
          </div>
        </div>
      </Row>
    </Section>
  )
}
