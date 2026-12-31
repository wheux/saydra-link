// 统一键鼠快捷键状态机（纯逻辑、无钩子强依赖、可注入时钟直接单元测试）：
// 1. 兼容旧版 ShortcutBindings 单绑定模式（保留原有 test:hotkey 100% 通过）
// 2. 支持 v0.5.1 多绑定 ShortcutEntry：左右 Alt 单独/同时绑定、鼠标侧键 1/2、鼠标中键及键鼠组合
// 3. 每个绑定独立触发方式：hold（按住说话）/ toggle（单击切换）/ hybrid（智能混合 + 自定义长按判定时间默认 300ms）
// 4. 支持按绑定控制是否拦截原始鼠标功能（默认拦截浏览器前进/后退）与按前台应用生效/禁用
// 5. 防键鼠同时触发重复创建会话、防快按快松卡死、不干扰 Alt+Tab / Alt+F4
import {
  buildDefaultEntriesFromLegacy,
  DEFAULT_LONG_PRESS_MS,
  isMouseKey,
  matchesAppScope,
  sameShortcutKeys,
  VK,
  type DictationMode,
  type ShortcutAction,
  type ShortcutBindings,
  type ShortcutEntry
} from '../shared/keys'
import { MAX_RECORD_MS } from '../shared/types'

const CHORD_TAP_EXTRA_MS = 150
const MIN_RECORD_MS = 350

export interface DictationKeyHandlers {
  onStart: (mode: DictationMode, entry?: ShortcutEntry) => void
  onModeChange: (mode: DictationMode) => void
  onHandsFree: () => void
  onStop: () => void
  onCancel: () => void
  onPasteLast?: () => void
  onAction?: (action: Exclude<ShortcutAction, DictationMode | 'pasteLast'>, entry?: ShortcutEntry) => void
  onCancelProcessing?: () => boolean
  isBusy: () => boolean
  getFrontAppName?: () => string | null
  getEntries?: () => readonly ShortcutEntry[]
  onTriggerObserved?: (entry: ShortcutEntry) => void
}

type Phase = 'idle' | 'holding' | 'handsFree'
const DICTATION_MODES: readonly DictationMode[] = ['dictate', 'translate', 'ask']

// 单独按下 Ctrl/Shift/Fn 不弹菜单可透传；Alt/Win/鼠标侧键按配置决定是否拦截
const keyboardPassesThrough = (vk: number) =>
  vk === VK.LCtrl || vk === VK.RCtrl || vk === VK.LShift || vk === VK.RShift || vk === VK.Fn

function isDictationAction(a: ShortcutAction): a is DictationMode {
  return a === 'dictate' || a === 'translate' || a === 'ask'
}

export function createDictationKeyMachine(
  getBindings: () => ShortcutBindings,
  h: DictationKeyHandlers,
  now: () => number = Date.now
) {
  let phase: Phase = 'idle'
  let mode: DictationMode = 'dictate'
  let activeEntry: ShortcutEntry | null = null
  let pressedAt = 0
  let startedAt = 0
  let settling = false
  const pressed = new Set<number>()
  const swallowed = new Set<number>()

  const getActiveEntries = (): readonly ShortcutEntry[] => {
    const raw = h.getEntries ? h.getEntries() : buildDefaultEntriesFromLegacy(getBindings())
    const frontApp = h.getFrontAppName?.() ?? null
    return raw.filter((e) => e.enabled && e.keys.length > 0 && matchesAppScope(frontApp, e.appScope, e.appList))
  }

  const matchesPressed = (keys: readonly number[]) =>
    keys.length === pressed.size && keys.every((k) => pressed.has(k))

  const findMatchedEntry = (): ShortcutEntry | null => {
    const list = getActiveEntries()
    // 优先匹配多键组合，再匹配单键
    const sorted = [...list].sort((a, b) => b.keys.length - a.keys.length)
    return sorted.find((e) => matchesPressed(e.keys)) ?? null
  }

  const isPrefixBaseKey = (vk: number): ShortcutEntry | null => {
    const list = getActiveEntries()
    return list.find((e) => e.keys.length > 1 && e.keys[0] === vk) ?? null
  }

  const shouldSwallow = (vk: number, entry?: ShortcutEntry | null, force = false): boolean => {
    if (isMouseKey(vk)) {
      if (entry && !entry.interceptOriginal) return false
      swallowed.add(vk)
      return true
    }
    if (!force && keyboardPassesThrough(vk)) return false
    swallowed.add(vk)
    return true
  }

  const end = (stop: boolean) => {
    const recorded = now() - startedAt
    const triggerMode = activeEntry?.triggerMode ?? 'hybrid'
    phase = 'idle'
    activeEntry = null
    settling = pressed.size > 0
    // 单击切换模式或按住超过最小有效时长均正常停止；极短误触且未明确单击则取消
    if (stop && (triggerMode === 'toggle' || triggerMode === 'hold' || recorded >= MIN_RECORD_MS)) {
      h.onStop()
    } else {
      h.onCancel()
    }
  }

  function keydown(vk: number): boolean {
    if (pressed.has(vk)) return swallowed.has(vk)
    pressed.add(vk)

    if (settling) {
      const list = getActiveEntries()
      const belongs = list.find((e) => e.keys.includes(vk))
      return belongs ? shouldSwallow(vk, belongs) : false
    }

    if (phase === 'idle') {
      if (vk === VK.Escape && h.isBusy() && h.onCancelProcessing?.()) return shouldSwallow(vk, null, true)

      const matched = findMatchedEntry()
      if (!matched) {
        const prefix = pressed.size === 1 ? isPrefixBaseKey(vk) : null
        return prefix ? shouldSwallow(vk, prefix) : false
      }

      h.onTriggerObserved?.(matched)

      if (matched.action === 'pasteLast') {
        h.onPasteLast?.()
        return shouldSwallow(vk, matched, true)
      }
      if (matched.action === 'cancelRecording') {
        if (h.isBusy() && h.onCancelProcessing?.()) return shouldSwallow(vk, matched, true)
        h.onAction?.('cancelRecording', matched)
        return shouldSwallow(vk, matched, true)
      }
      if (!isDictationAction(matched.action)) {
        h.onAction?.(matched.action, matched)
        return shouldSwallow(vk, matched, true)
      }

      if (h.isBusy()) return shouldSwallow(vk, matched)

      activeEntry = matched
      mode = matched.action
      pressedAt = startedAt = now()
      if (matched.triggerMode === 'toggle') {
        // 模式 B：单击切换，按下即进入免提模式，松开不结束，再按一次结束
        phase = 'handsFree'
        h.onStart(mode, matched)
        h.onHandsFree()
      } else {
        phase = 'holding'
        h.onStart(mode, matched)
      }
      return shouldSwallow(vk, matched)
    }

    if (phase === 'holding') {
      // 仅允许同一基础键叠加修饰键切换模式（如按住右 Alt 再按右 Shift/Space），绝不因键鼠同时按而重复开会话
      const matched = findMatchedEntry()
      if (matched && isDictationAction(matched.action) && matched.action !== mode && activeEntry && matched.keys[0] === activeEntry.keys[0]) {
        mode = matched.action
        activeEntry = matched
        h.onModeChange(mode)
        return shouldSwallow(vk, matched, true)
      }
      if (vk === VK.Escape) {
        end(false)
        return shouldSwallow(vk, null, true)
      }
      // 如果按下的是另一个绑定到语音输入的鼠标/键盘键（例如按着 Alt 又误碰鼠标侧键），吞掉但不重开会话
      const anotherEntry = getActiveEntries().find((e) => e.keys.length === 1 && e.keys[0] === vk && isDictationAction(e.action))
      if (anotherEntry) {
        return shouldSwallow(vk, anotherEntry)
      }
      // 例如 Alt+Tab / Alt+F4：立即取消录音并把按键放行给系统
      end(false)
      return false
    }

    // handsFree 阶段：再次按下同一语音输入绑定或任意同动作单键停止；Esc 或取消绑定则取消
    if (vk === VK.Escape) {
      end(false)
      return shouldSwallow(vk, null, true)
    }
    const matched = findMatchedEntry()
    if (matched) {
      if (matched.action === 'cancelRecording') {
        end(false)
        return shouldSwallow(vk, matched, true)
      }
      if (isDictationAction(matched.action)) {
        end(true)
        return shouldSwallow(vk, matched)
      }
      if (matched.action === 'toggleVmicMute' || matched.action === 'toggleRefine' || matched.action === 'cycleSubject') {
        h.onAction?.(matched.action, matched)
        return shouldSwallow(vk, matched, true)
      }
    }
    // 兼容原逻辑：在免提状态下按主录音键停止
    const baseDictate = getActiveEntries().find((e) => DICTATION_MODES.includes(e.action as DictationMode) && e.keys[0] === vk)
    if (baseDictate) {
      end(true)
      return shouldSwallow(vk, baseDictate)
    }
    return false
  }

  function keyup(vk: number): boolean {
    pressed.delete(vk)
    const eaten = swallowed.delete(vk)
    if (!pressed.size) settling = false
    if (phase !== 'holding' || !activeEntry) return eaten

    // 触发主键松开（兼容单键、组合键主键以及键鼠组合的鼠标主键）
    const primaryKey = activeEntry.keys.find(isMouseKey) ?? activeEntry.keys[0]
    if (vk !== primaryKey) return eaten

    if (activeEntry.triggerMode === 'hold') {
      // 模式 A：按住说话，松开立刻结束并上屏（快按快松也走正常停止，交给远程/本地状态机平滑处理）
      end(true)
      return eaten
    }

    // 模式 C：智能混合——短于 longPressMs 进入免提，长于等于则松开结束
    const baseThreshold = Math.max(120, activeEntry.longPressMs || DEFAULT_LONG_PRESS_MS)
    const chord = activeEntry.keys.length > 1
    const threshold = chord ? baseThreshold + CHORD_TAP_EXTRA_MS : baseThreshold
    if (now() - pressedAt < threshold) {
      phase = 'handsFree'
      h.onHandsFree()
    } else {
      end(true)
    }
    return eaten
  }

  return {
    get phase() {
      return phase
    },
    get mode() {
      return mode
    },
    get activeEntry() {
      return activeEntry
    },
    key(vk: number, down: boolean): boolean {
      return down ? keydown(vk) : keyup(vk)
    },
    click(action: 'start' | 'finish' | 'cancel') {
      if (action === 'start' && phase === 'idle' && !h.isBusy()) {
        phase = 'handsFree'
        mode = 'dictate'
        activeEntry = null
        startedAt = now()
        h.onStart('dictate')
        h.onHandsFree()
      } else if (action === 'finish' && phase !== 'idle') {
        end(true)
      } else if (action === 'cancel' && phase !== 'idle') {
        end(false)
      }
    },
    /** 手机端主动停止或发生异常时，安全把键鼠状态机复位回空闲（绝不二次回调 onStop/onCancel 造成死循环） */
    forceReset() {
      phase = 'idle'
      activeEntry = null
      settling = false
      pressed.clear()
      swallowed.clear()
    },
    timeout() {
      if (phase !== 'idle' && now() - startedAt >= MAX_RECORD_MS) end(true)
    },
    hasMatchingConflict(keys: number[], editingId?: string) {
      return getActiveEntries().some((e) => e.id !== editingId && sameShortcutKeys(e.keys, keys))
    }
  }
}

export type DictationKeyMachine = ReturnType<typeof createDictationKeyMachine>
