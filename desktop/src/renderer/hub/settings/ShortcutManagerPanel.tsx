// 快捷键与鼠标侧键管理面板（嵌入「设置 → 快捷键」，支持多绑定、独立触发模式、拦截原功能、应用范围、鼠标按键检测与钩子诊断）
import { useEffect, useState } from 'preact/hooks'
import {
  ACTION_LABELS,
  DEFAULT_LONG_PRESS_MS,
  isMouseKey,
  RECORDING_STATE_LABELS,
  shortcutLabel,
  TRIGGER_MODE_LABELS,
  type ShortcutAction,
  type ShortcutAppScope,
  type ShortcutConfigV2,
  type ShortcutDiagnostics,
  type ShortcutEntry,
  type ShortcutTriggerMode
} from '../../../shared/keys'
import { Button, Icon, Switch, useToast } from '../ui'

const ACTIONS = Object.keys(ACTION_LABELS) as ShortcutAction[]
const TRIGGERS = Object.keys(TRIGGER_MODE_LABELS) as ShortcutTriggerMode[]

function fmtTime(ts: number | null): string {
  if (!ts) return '尚未触发'
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

export function ShortcutManagerPanel() {
  const toast = useToast()
  const [cfg, setCfg] = useState<ShortcutConfigV2 | null>(null)
  const [capturingId, setCapturingId] = useState<string | null>(null)
  const [captureErr, setCaptureErr] = useState('')
  const [diagOpen, setDiagOpen] = useState(false)
  const [diag, setDiag] = useState<ShortcutDiagnostics | null>(null)
  const [mouseTesting, setMouseTesting] = useState(false)
  const [mouseEvents, setMouseEvents] = useState<Array<{ name: string; down: boolean; at: number }>>([])
  const [expandedId, setExpandedId] = useState<string | null>(null)

  const reload = async () => {
    const [c, d] = await Promise.all([window.rea.getShortcutConfigV2(), window.rea.getShortcutDiagnostics()])
    setCfg(c)
    setDiag(d)
  }

  useEffect(() => {
    void reload()
    window.rea.onMouseTestEvent((ev) => {
      setMouseEvents((prev) => [{ name: ev.name, down: ev.down, at: ev.at }, ...prev].slice(0, 6))
    })
    return () => {
      window.rea.setMouseTestMode(false)
    }
  }, [])

  if (!cfg) return null

  const saveCfg = async (next: ShortcutConfigV2, msg?: string) => {
    const saved = await window.rea.saveShortcutConfigV2(next)
    setCfg(saved)
    if (msg) toast(msg)
    if (diagOpen) setDiag(await window.rea.getShortcutDiagnostics())
  }

  const updateEntry = (id: string, patch: Partial<ShortcutEntry>, msg?: string) => {
    const entries = cfg.entries.map((e) => (e.id === id ? { ...e, ...patch } : e))
    void saveCfg({ ...cfg, entries }, msg)
  }

  const addEntry = () => {
    const id = `sc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    const nextEntry: ShortcutEntry = {
      id,
      action: 'dictate',
      keys: [],
      triggerMode: 'hold',
      longPressMs: cfg.defaultLongPressMs || DEFAULT_LONG_PRESS_MS,
      interceptOriginal: true,
      appScope: 'all',
      appList: [],
      enabled: true
    }
    const nextCfg: ShortcutConfigV2 = { ...cfg, entries: [...cfg.entries, nextEntry] }
    void saveCfg(nextCfg).then(() => void startCapture(id))
  }

  const removeEntry = (id: string) => {
    void saveCfg({ ...cfg, entries: cfg.entries.filter((e) => e.id !== id) }, '已删除快捷键')
  }

  const startCapture = async (entryId: string) => {
    setCapturingId(entryId)
    setCaptureErr('')
    const res = await window.rea.captureShortcutEntry(entryId)
    setCapturingId(null)
    if (!res) return
    if (!res.ok) {
      setCaptureErr(res.error)
      toast(res.error, 'err')
      return
    }
    const hasMouse = res.keys.some(isMouseKey)
    updateEntry(
      entryId,
      {
        keys: res.keys,
        // 新录鼠标侧键时默认拦截浏览器前进/后退
        ...(hasMouse ? { interceptOriginal: true } : {})
      },
      `已绑定：${shortcutLabel(res.keys)}`
    )
  }

  const toggleMouseTest = (on: boolean) => {
    setMouseTesting(on)
    setMouseEvents([])
    window.rea.setMouseTestMode(on)
  }

  return (
    <div class="v05-stack">
      <div class="v05-banner info">
        支持同时绑定键盘（左 Alt / 右 Alt / 组合键）与鼠标侧键（鼠标侧键 1 / 侧键 2 / 中键），同一功能可添加多个快捷键并各自独立设置「按住说话 / 单击切换 / 智能混合」。Esc 固定用于取消录音。
      </div>

      {/* 全局鼠标侧键开关与快捷操作栏 */}
      <div class="v05-row">
        <div>
          <b>启用鼠标侧键 / 中键全局快捷键</b>
          <p class="field-hint">关闭后立即卸载鼠标钩子并恢复浏览器前进/后退等全部原始按键功能。</p>
        </div>
        <Switch
          label="启用鼠标快捷键"
          checked={cfg.mouseHookEnabled}
          onChange={(v) => void saveCfg({ ...cfg, mouseHookEnabled: v }, v ? '已启用鼠标侧键快捷键' : '已关闭鼠标快捷键并恢复原始按键功能')}
        />
      </div>

      <div class="v05-row">
        <div>
          <b>默认长按判定时间（毫秒）</b>
          <p class="field-hint">智能混合模式下短于该时长进入免提，长于该时长松开结束（推荐 300ms）。</p>
        </div>
        <input
          class="field small"
          type="number"
          min={120}
          max={1500}
          step={50}
          value={cfg.defaultLongPressMs}
          onBlur={(e) => {
            const ms = Math.max(120, Math.min(1500, Number(e.currentTarget.value) || DEFAULT_LONG_PRESS_MS))
            void saveCfg({ ...cfg, defaultLongPressMs: ms }, `默认长按判定已设为 ${ms} ms`)
          }}
        />
      </div>

      <div class="v05-inline-inputs">
        <Button variant="primary" size="sm" onClick={addEntry}>
          <Icon name="add" size={14} />
          添加键盘 / 鼠标快捷键
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={async () => {
            const saved = await window.rea.applyShortcutPreset('recommended_mouse_alt')
            setCfg(saved)
            toast('已应用推荐预设：右 Alt 智能混合 + 侧键 1 按住 + 侧键 2 单击免提')
          }}
        >
          套用推荐键鼠预设（可选）
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={async () => {
            const saved = await window.rea.applyShortcutPreset('default_keyboard')
            setCfg(saved)
            toast('已恢复默认键盘快捷键')
          }}
        >
          恢复默认
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={async () => {
            const next = !diagOpen
            setDiagOpen(next)
            if (next) setDiag(await window.rea.getShortcutDiagnostics())
          }}
        >
          {diagOpen ? '收起诊断与鼠标测试' : '鼠标检测与钩子诊断'}
        </Button>
      </div>

      {captureErr && <div class="v05-banner warn">{captureErr}</div>}

      {/* 绑定条目列表 */}
      <div class="clip-list">
        {cfg.entries.map((entry) => {
          const isCap = capturingId === entry.id
          const hasMouse = entry.keys.some(isMouseKey)
          const expanded = expandedId === entry.id
          return (
            <div class="v05-card" key={entry.id}>
              <div class="v05-inline-inputs">
                <Switch
                  label="启用此快捷键"
                  checked={entry.enabled}
                  onChange={(v) => updateEntry(entry.id, { enabled: v })}
                />
                <select
                  class="field"
                  value={entry.action}
                  onChange={(e) => updateEntry(entry.id, { action: e.currentTarget.value as ShortcutAction })}
                >
                  {ACTIONS.map((a) => (
                    <option value={a} key={a}>{ACTION_LABELS[a]}</option>
                  ))}
                </select>
                <Button
                  variant={isCap ? 'accent' : 'outline'}
                  size="sm"
                  onClick={() => (isCap ? window.rea.cancelCapture() : void startCapture(entry.id))}
                >
                  {isCap ? '请直接按下键盘键或鼠标侧键…' : entry.keys.length ? shortcutLabel(entry.keys) : '点击录制按键'}
                </Button>
                <select
                  class="field"
                  value={entry.triggerMode}
                  onChange={(e) => updateEntry(entry.id, { triggerMode: e.currentTarget.value as ShortcutTriggerMode })}
                >
                  {TRIGGERS.map((t) => (
                    <option value={t} key={t}>{TRIGGER_MODE_LABELS[t]}</option>
                  ))}
                </select>
                <Button variant="ghost" size="sm" onClick={() => setExpandedId(expanded ? null : entry.id)}>
                  {expanded ? '收起' : '高级'}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => removeEntry(entry.id)}>
                  删除
                </Button>
              </div>

              {expanded && (
                <div class="v05-stack">
                  {entry.triggerMode === 'hybrid' && (
                    <div class="v05-row">
                      <span class="clip-meta">该快捷键长按判定阈值（ms）</span>
                      <input
                        class="field small"
                        type="number"
                        min={120}
                        max={1500}
                        step={50}
                        value={entry.longPressMs}
                        onBlur={(e) =>
                          updateEntry(entry.id, { longPressMs: Math.max(120, Number(e.currentTarget.value) || DEFAULT_LONG_PRESS_MS) })
                        }
                      />
                    </div>
                  )}
                  {hasMouse && (
                    <div class="v05-row">
                      <span class="clip-meta">拦截鼠标原始功能（勾选后录音时不会触发浏览器后退/前进）</span>
                      <Switch
                        label="拦截原始鼠标功能"
                        checked={entry.interceptOriginal}
                        onChange={(v) => updateEntry(entry.id, { interceptOriginal: v })}
                      />
                    </div>
                  )}
                  <div class="v05-inline-inputs">
                    <span class="clip-meta">应用范围：</span>
                    <select
                      class="field"
                      value={entry.appScope}
                      onChange={(e) => updateEntry(entry.id, { appScope: e.currentTarget.value as ShortcutAppScope })}
                    >
                      <option value="all">全部应用生效</option>
                      <option value="only">仅在指定应用中生效</option>
                      <option value="exclude">在指定应用中禁用</option>
                    </select>
                    {entry.appScope !== 'all' && (
                      <input
                        class="field"
                        value={entry.appList.join(', ')}
                        placeholder="进程名逗号分隔，如 chrome.exe, code.exe"
                        onBlur={(e) =>
                          updateEntry(entry.id, {
                            appList: e.currentTarget.value
                              .split(/[,，\s]+/)
                              .map((s) => s.trim())
                              .filter(Boolean)
                          })
                        }
                      />
                    )}
                  </div>
                </div>
              )}
            </div>
          )
        })}
      </div>

      {/* 快捷键诊断与鼠标按键检测区 */}
      {diagOpen && diag && (
        <div class="v05-card">
          <div class="v05-row">
            <b>快捷键与鼠标钩子诊断（不记录任何日常打字内容）</b>
            <div class="v05-inline-inputs">
              <Button variant="outline" size="sm" onClick={async () => setDiag(await window.rea.getShortcutDiagnostics())}>
                刷新状态
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={async () => {
                  const res = await window.rea.reinitInputHooks()
                  toast(res.message, res.ok ? 'ok' : 'err')
                  setDiag(await window.rea.getShortcutDiagnostics())
                }}
              >
                手动重新初始化快捷键
              </Button>
            </div>
          </div>

          <div class="clip-meta">
            键盘钩子：{diag.keyboardHookActive ? `运行中（已注册 ${diag.keyboardHookInstalls} 次）` : `未激活（${diag.keyboardHookError ?? '未知'}）`}
            {' · '}
            鼠标钩子：{diag.mouseHookActive ? `运行中（已注册 ${diag.mouseHookInstalls} 次）` : `未激活（${diag.mouseHookError ?? '已关闭或未安装'}）`}
          </div>
          <div class="clip-meta">
            当前录音状态：<b>{RECORDING_STATE_LABELS[diag.recordingState]}</b>
            {' · '}
            手机连接：{diag.phoneConnected ? `已连接（${diag.phoneDeviceName ?? 'Android'}）` : '未连接'}
            {' · '}
            最近触发：{diag.lastTriggerLabel ? `${diag.lastTriggerLabel} @ ${fmtTime(diag.lastTriggerAt)}` : '尚未触发'}
          </div>
          {diag.lastFailureReason && <div class="v05-banner warn">最近失败原因：{diag.lastFailureReason}</div>}

          <div class="v05-row">
            <div>
              <b>鼠标侧键 / 中键实时检测</b>
              <p class="field-hint">开启后按下鼠标侧键 1、侧键 2 或中键，下方立即显示按键识别结果。</p>
            </div>
            <Switch label="鼠标检测模式" checked={mouseTesting} onChange={toggleMouseTest} />
          </div>
          {mouseTesting && (
            <div class="v05-banner info">
              {mouseEvents.length
                ? mouseEvents.map((ev) => `${fmtTime(ev.at)} ${ev.down ? '按下' : '松开'}「${ev.name}」`).join('  |  ')
                : '检测已开启：请现在按下鼠标侧键 1（后退）、侧键 2（前进）或鼠标中键…'}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
