// 键盘与鼠标统一虚拟键码及自定义快捷键模型（供全局钩子、统一状态机与设置页共享）
// macOS 按键通过 platform/mac-keys.ts 映射到同一组键码；鼠标侧键/中键放在 0x101..0x103，绝不与 Windows VK 冲突。

const nodePlatform = (globalThis as { process?: { platform?: string } }).process?.platform
export const IS_MAC = nodePlatform ? nodePlatform === 'darwin' : /Mac/.test(globalThis.navigator?.userAgent ?? '')

export const VK = {
  Backspace: 0x08,
  Tab: 0x09,
  Enter: 0x0d,
  Escape: 0x1b,
  Space: 0x20,
  LWin: 0x5b,
  RWin: 0x5c,
  LShift: 0xa0,
  RShift: 0xa1,
  LCtrl: 0xa2,
  RCtrl: 0xa3,
  LAlt: 0xa4,
  RAlt: 0xa5,
  F24: 0x87,
  Fn: 0x100, // macOS 🌐 / fn 键
  // 鼠标自定义快捷键虚拟键码（与 Windows VK 1..254 与 Fn 完全隔离）
  MouseMiddle: 0x101,
  MouseX1: 0x102,
  MouseX2: 0x103
} as const

export const isMouseKey = (vk: number): boolean =>
  vk === VK.MouseMiddle || vk === VK.MouseX1 || vk === VK.MouseX2

export type DictationMode = 'dictate' | 'translate' | 'ask'

/** 全部可绑定动作（涵盖键盘与鼠标侧键） */
export type ShortcutAction =
  | 'dictate'
  | 'translate'
  | 'ask'
  | 'pasteLast'
  | 'cancelRecording'
  | 'toggleRefine'
  | 'cycleSubject'
  | 'toggleVmicMute'

/** 每个快捷键可独立选择的触发模式 */
export type ShortcutTriggerMode = 'hold' | 'toggle' | 'hybrid'

/** 鼠标/键盘快捷键生效的应用范围 */
export type ShortcutAppScope = 'all' | 'only' | 'exclude'

/** 10 态统一录音状态（电脑与手机远程同步共用） */
export type RecordingLifecycleState =
  | 'idle'
  | 'requesting_start'
  | 'awaiting_phone_ack'
  | 'recording'
  | 'requesting_stop'
  | 'recognizing'
  | 'polishing'
  | 'completed'
  | 'cancelled'
  | 'error'

export const RECORDING_STATE_LABELS: Record<RecordingLifecycleState, string> = {
  idle: '空闲',
  requesting_start: '请求启动',
  awaiting_phone_ack: '等待手机确认',
  recording: '正在录音',
  requesting_stop: '请求停止',
  recognizing: '正在识别',
  polishing: '正在润色',
  completed: '已完成',
  cancelled: '已取消',
  error: '异常'
}

export const ACTION_LABELS: Record<ShortcutAction, string> = {
  dictate: '语音输入',
  translate: '语音翻译',
  ask: '改写选中文字',
  pasteLast: '粘贴上一次转录',
  cancelRecording: '取消当前录音',
  toggleRefine: '开启/关闭 AI 润色',
  cycleSubject: '切换学科模式',
  toggleVmicMute: '通用麦克风静音切换'
}

export const TRIGGER_MODE_LABELS: Record<ShortcutTriggerMode, string> = {
  hold: '按住说话（松开结束）',
  toggle: '单击切换（开/关免提）',
  hybrid: '智能混合（短按免提/长按按住）'
}

// 快捷键按键序列；第 1 个键或鼠标键为主键
export type Shortcut = number[]

/** 原有单绑定结构（保留向后兼容旧配置和既有测试） */
export interface ShortcutBindings {
  dictate: Shortcut
  translate: Shortcut
  ask: Shortcut
  pasteLast: Shortcut
}

/** v0.5.1 扩展的多绑定快捷键条目 */
export interface ShortcutEntry {
  id: string
  action: ShortcutAction
  keys: Shortcut
  triggerMode: ShortcutTriggerMode
  longPressMs: number // 智能混合长按判定时间，默认 300ms
  interceptOriginal: boolean // 鼠标侧键默认 true，拦截浏览器前进/后退
  appScope: ShortcutAppScope
  appList: string[] // 进程名或关键字，如 chrome.exe / msedge.exe
  enabled: boolean
}

export interface ShortcutConfigV2 {
  entries: ShortcutEntry[]
  mouseHookEnabled: boolean
  defaultLongPressMs: number
}

export interface ShortcutDiagnostics {
  keyboardHookActive: boolean
  keyboardHookInstalls: number
  keyboardHookError: string | null
  mouseHookActive: boolean
  mouseHookInstalls: number
  mouseHookError: string | null
  lastTriggerAt: number | null
  lastTriggerLabel: string | null
  lastTriggerAction: ShortcutAction | null
  recordingState: RecordingLifecycleState
  phoneConnected: boolean
  phoneDeviceName: string | null
  lastFailureReason: string | null
  activeFrontApp: string | null
  bindingsSummary: Array<{
    id: string
    action: ShortcutAction
    label: string
    triggerMode: ShortcutTriggerMode
    enabled: boolean
    interceptOriginal: boolean
  }>
}

export const WIN_BINDINGS: ShortcutBindings = {
  dictate: [VK.RAlt],
  translate: [VK.RAlt, VK.RShift],
  ask: [VK.RAlt, VK.Space],
  pasteLast: []
}

export const MAC_BINDINGS: ShortcutBindings = {
  dictate: [VK.Fn],
  translate: [VK.Fn, VK.LShift],
  ask: [VK.Fn, VK.Space],
  pasteLast: []
}

export const DEFAULT_BINDINGS: ShortcutBindings = IS_MAC ? MAC_BINDINGS : WIN_BINDINGS

export const DEFAULT_LONG_PRESS_MS = 300

export function buildDefaultEntriesFromLegacy(b: ShortcutBindings, longPressMs = DEFAULT_LONG_PRESS_MS): ShortcutEntry[] {
  const list: ShortcutEntry[] = []
  if (b.dictate.length) {
    list.push({
      id: 'legacy-dictate',
      action: 'dictate',
      keys: [...b.dictate],
      triggerMode: 'hybrid',
      longPressMs,
      interceptOriginal: true,
      appScope: 'all',
      appList: [],
      enabled: true
    })
  }
  if (b.translate.length) {
    list.push({
      id: 'legacy-translate',
      action: 'translate',
      keys: [...b.translate],
      triggerMode: 'hybrid',
      longPressMs,
      interceptOriginal: true,
      appScope: 'all',
      appList: [],
      enabled: true
    })
  }
  if (b.ask.length) {
    list.push({
      id: 'legacy-ask',
      action: 'ask',
      keys: [...b.ask],
      triggerMode: 'hybrid',
      longPressMs,
      interceptOriginal: true,
      appScope: 'all',
      appList: [],
      enabled: true
    })
  }
  if (b.pasteLast.length) {
    list.push({
      id: 'legacy-paste-last',
      action: 'pasteLast',
      keys: [...b.pasteLast],
      triggerMode: 'toggle',
      longPressMs,
      interceptOriginal: true,
      appScope: 'all',
      appList: [],
      enabled: true
    })
  }
  return list
}

/** 推荐预设（可选一键应用，绝不强制覆盖用户已有设置）：右 Alt 智能混合 + 鼠标侧键 1 按住 + 鼠标侧键 2 单击免提 */
export function buildRecommendedMouseAltPreset(longPressMs = DEFAULT_LONG_PRESS_MS): ShortcutEntry[] {
  return [
    {
      id: 'preset-ralt-dictate',
      action: 'dictate',
      keys: [VK.RAlt],
      triggerMode: 'hybrid',
      longPressMs,
      interceptOriginal: true,
      appScope: 'all',
      appList: [],
      enabled: true
    },
    {
      id: 'preset-x1-hold',
      action: 'dictate',
      keys: [VK.MouseX1],
      triggerMode: 'hold',
      longPressMs,
      interceptOriginal: true,
      appScope: 'all',
      appList: [],
      enabled: true
    },
    {
      id: 'preset-x2-toggle',
      action: 'dictate',
      keys: [VK.MouseX2],
      triggerMode: 'toggle',
      longPressMs,
      interceptOriginal: true,
      appScope: 'all',
      appList: [],
      enabled: true
    },
    {
      id: 'preset-translate',
      action: 'translate',
      keys: [VK.RAlt, VK.RShift],
      triggerMode: 'hybrid',
      longPressMs,
      interceptOriginal: true,
      appScope: 'all',
      appList: [],
      enabled: true
    },
    {
      id: 'preset-ask',
      action: 'ask',
      keys: [VK.RAlt, VK.Space],
      triggerMode: 'hybrid',
      longPressMs,
      interceptOriginal: true,
      appScope: 'all',
      appList: [],
      enabled: true
    }
  ]
}

const NAMES: Record<number, string> = {
  [VK.Backspace]: 'Backspace',
  [VK.Tab]: 'Tab',
  [VK.Enter]: 'Enter',
  [VK.Escape]: 'Esc',
  [VK.Space]: 'Space',
  [VK.LWin]: '左 Win',
  [VK.RWin]: '右 Win',
  [VK.LShift]: '左 Shift',
  [VK.RShift]: '右 Shift',
  [VK.LCtrl]: '左 Ctrl',
  [VK.RCtrl]: '右 Ctrl',
  [VK.LAlt]: '左 Alt',
  [VK.RAlt]: '右 Alt',
  [VK.MouseMiddle]: '鼠标中键',
  [VK.MouseX1]: '鼠标侧键 1',
  [VK.MouseX2]: '鼠标侧键 2',
  0x14: 'CapsLock',
  0x2d: 'Insert',
  0x2e: 'Delete',
  0x24: 'Home',
  0x23: 'End',
  0x21: 'PageUp',
  0x22: 'PageDown',
  0x25: '←',
  0x26: '↑',
  0x27: '→',
  0x28: '↓'
}

const MAC_NAMES: Record<number, string> = {
  [VK.Fn]: 'Fn',
  [VK.LWin]: '左 ⌘ Command',
  [VK.RWin]: '右 ⌘ Command',
  [VK.LCtrl]: '左 ⌃ Control',
  [VK.RCtrl]: '右 ⌃ Control',
  [VK.LAlt]: '左 ⌥ Option',
  [VK.RAlt]: '右 ⌥ Option',
  [VK.LShift]: '左 ⇧ Shift',
  [VK.RShift]: '右 ⇧ Shift',
  [VK.MouseMiddle]: '鼠标中键',
  [VK.MouseX1]: '鼠标侧键 1',
  [VK.MouseX2]: '鼠标侧键 2',
  [VK.Backspace]: 'Delete',
  [VK.Enter]: 'Return',
  0x2e: '⌦ Delete'
}

export function keyName(vk: number): string {
  if (IS_MAC && MAC_NAMES[vk]) return MAC_NAMES[vk]
  if (NAMES[vk]) return NAMES[vk]
  if ((vk >= 0x30 && vk <= 0x39) || (vk >= 0x41 && vk <= 0x5a)) return String.fromCharCode(vk)
  if (vk >= 0x70 && vk <= 0x87) return `F${vk - 0x6f}`
  if (vk >= 0x60 && vk <= 0x69) return `Num ${vk - 0x60}`
  return `键 ${vk}`
}

export const shortcutLabel = (s: Shortcut): string => (s.length ? s.map(keyName).join(' + ') : '未设置')

const isTypingKey = (vk: number) =>
  (vk >= 0x30 && vk <= 0x39) ||
  (vk >= 0x41 && vk <= 0x5a) ||
  (vk >= 0x60 && vk <= 0x6f) ||
  (vk >= 0xba && vk <= 0xe2) ||
  vk === VK.Space ||
  vk === VK.Enter ||
  vk === VK.Tab ||
  vk === VK.Backspace

export const MAX_SHORTCUT_KEYS = 3

export function sameShortcutKeys(a: Shortcut, b: Shortcut): boolean {
  return a.length === b.length && a.every((k) => b.includes(k))
}

export function shortcutError(keys: Shortcut, target: keyof ShortcutBindings, bindings: ShortcutBindings): string | null {
  if (keys.length > MAX_SHORTCUT_KEYS) return '快捷键必须包含3个或更少的键'
  if (keys.includes(VK.Escape)) return '此快捷键已保留供系统使用'
  if (keys.every(isTypingKey)) return '快捷键不能只包含字母和数字'
  const clash = (Object.keys(bindings) as (keyof ShortcutBindings)[]).some((k) => k !== target && sameShortcutKeys(bindings[k], keys))
  return clash ? '此快捷键已在使用中' : null
}

export function entryShortcutError(
  keys: Shortcut,
  entries: readonly ShortcutEntry[],
  editingId?: string
): string | null {
  if (!keys.length) return '请按下要绑定的键盘按键或鼠标侧键'
  if (keys.length > MAX_SHORTCUT_KEYS) return '快捷键最多包含 3 个按键'
  if (keys.includes(VK.Escape)) return 'Esc 已保留用于取消录音'
  if (keys.every(isTypingKey)) return '不能只绑定纯打字字母或数字，请使用 Alt/功能键/组合键或鼠标侧键'
  // 禁止覆盖 Windows 系统核心组合 Alt+Tab / Alt+F4
  const hasAlt = keys.includes(VK.LAlt) || keys.includes(VK.RAlt)
  if (hasAlt && (keys.includes(VK.Tab) || keys.includes(0x73 /* F4 */))) {
    return '不能占用系统保留快捷键（Alt+Tab / Alt+F4）'
  }
  const conflict = entries.find((e) => e.id !== editingId && e.enabled && sameShortcutKeys(e.keys, keys))
  if (conflict) {
    return `快捷键「${shortcutLabel(keys)}」已绑定到「${ACTION_LABELS[conflict.action]}」`
  }
  return null
}

export function matchesAppScope(appName: string | null | undefined, scope: ShortcutAppScope, appList: readonly string[]): boolean {
  if (scope === 'all' || !appList.length) return true
  const cur = (appName ?? '').trim().toLowerCase()
  const hit = cur.length > 0 && appList.some((p) => {
    const clean = p.trim().toLowerCase()
    return clean.length > 0 && (cur === clean || cur.includes(clean))
  })
  return scope === 'only' ? hit : !hit
}

// Win32 WH_MOUSE_LL 消息常量与纯映射函数（与 Electron 解耦，供钩子与纯 Node 单元测试共用）
export const WM_MBUTTONDOWN = 0x0207
export const WM_MBUTTONUP = 0x0208
export const WM_XBUTTONDOWN = 0x020b
export const WM_XBUTTONUP = 0x020c
export const XBUTTON1 = 0x0001
export const XBUTTON2 = 0x0002

export function mapWinMouseMessage(wParam: number, mouseData: number): { vk: number; down: boolean } | null {
  if (wParam === WM_MBUTTONDOWN) return { vk: VK.MouseMiddle, down: true }
  if (wParam === WM_MBUTTONUP) return { vk: VK.MouseMiddle, down: false }
  if (wParam === WM_XBUTTONDOWN || wParam === WM_XBUTTONUP) {
    const hiword = (mouseData >>> 16) & 0xffff
    if (hiword === XBUTTON1) return { vk: VK.MouseX1, down: wParam === WM_XBUTTONDOWN }
    if (hiword === XBUTTON2) return { vk: VK.MouseX2, down: wParam === WM_XBUTTONDOWN }
  }
  return null
}
