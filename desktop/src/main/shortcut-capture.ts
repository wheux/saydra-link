// 快捷键录制器（支持同时录制键盘按键、左右 Alt、鼠标侧键 1/2、鼠标中键与键鼠组合）
import {
  entryShortcutError,
  shortcutError,
  VK,
  type Shortcut,
  type ShortcutBindings,
  type ShortcutEntry
} from '../shared/keys'
import type { CaptureResult, ShortcutTarget } from '../shared/hub'

const CAPTURE_TIMEOUT_MS = 15_000

export function createShortcutCapture(
  getBindings: () => ShortcutBindings,
  getEntries?: () => readonly ShortcutEntry[]
) {
  let target: ShortcutTarget | 'entry' | null = null
  let editingEntryId: string | undefined
  let resolve: ((r: CaptureResult) => void) | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  const pressed = new Set<number>()
  let chord: Shortcut = []

  function finish(result: CaptureResult): void {
    clearTimeout(timer)
    const done = resolve
    target = resolve = null
    editingEntryId = undefined
    pressed.clear()
    chord = []
    done?.(result)
  }

  return {
    get active() {
      return target !== null
    },
    start(t: ShortcutTarget): Promise<CaptureResult> {
      finish(null)
      target = t
      editingEntryId = undefined
      timer = setTimeout(() => finish(null), CAPTURE_TIMEOUT_MS)
      return new Promise((r) => (resolve = r))
    },
    startForEntry(entryId?: string): Promise<CaptureResult> {
      finish(null)
      target = 'entry'
      editingEntryId = entryId
      timer = setTimeout(() => finish(null), CAPTURE_TIMEOUT_MS)
      return new Promise((r) => (resolve = r))
    },
    cancel: () => finish(null),
    key(vk: number, down: boolean): boolean {
      if (!target) return false
      if (down) {
        if (vk === VK.Escape && !chord.length) {
          finish(null)
          return true
        }
        if (!pressed.has(vk)) {
          pressed.add(vk)
          if (!chord.includes(vk)) chord.push(vk)
        }
        return true
      }
      pressed.delete(vk)
      if (!pressed.size && chord.length) {
        const error =
          target === 'entry'
            ? entryShortcutError(chord, getEntries ? getEntries() : [], editingEntryId)
            : shortcutError(chord, target, getBindings())
        finish(error ? { ok: false, error } : { ok: true, keys: chord })
      }
      return true
    }
  }
}

export type ShortcutCapture = ReturnType<typeof createShortcutCapture>
