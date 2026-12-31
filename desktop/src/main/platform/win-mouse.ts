// Windows 全局低级鼠标钩子（Win32 WH_MOUSE_LL + koffi）：
// - 仅处理 WM_XBUTTONDOWN / WM_XBUTTONUP (XBUTTON1 / XBUTTON2) 与 WM_MBUTTONDOWN / WM_MBUTTONUP
// - 绝不拦截鼠标移动、左右键点击与滚轮滚动，回调内仅微秒级数值判断，零 CPU 占用
// - 返回 true 时拦截原始侧键功能（如防止录音时浏览器意外后退/前进），卸载或禁用后立即恢复原始行为
import { powerMonitor } from 'electron'
import { createRequire } from 'node:module'
import {
  mapWinMouseMessage,
  WM_MBUTTONDOWN,
  WM_MBUTTONUP,
  WM_XBUTTONDOWN,
  WM_XBUTTONUP
} from '../../shared/keys'
import type { KeyListener } from '.'
import type { HookStatusInfo } from './win-keyboard'

export { mapWinMouseMessage }

const require = createRequire(import.meta.url)

const WH_MOUSE_LL = 14
const LLMHF_INJECTED = 0x00000001

let mouseStatus: HookStatusInfo = { active: false, installs: 0, lastEventAt: null, lastError: null }
let activeReinstall: (() => boolean) | null = null

export function getMouseHookStatus(): HookStatusInfo {
  return { ...mouseStatus }
}

export function reinstallMouseHook(): boolean {
  return activeReinstall ? activeReinstall() : false
}

export function startMouseHook(listener: KeyListener): () => void {
  const koffi = require('koffi')
  const user32 = koffi.load('user32.dll')
  const kernel32 = koffi.load('kernel32.dll')
  const POINT = koffi.struct('SAYDRA_POINT', { x: 'int32', y: 'int32' })
  const MSLL = koffi.struct('MSLLHOOKSTRUCT', {
    pt: POINT,
    mouseData: 'uint32',
    flags: 'uint32',
    time: 'uint32',
    dwExtraInfo: 'uintptr'
  })
  const MOUSEHOOKPROC = koffi.proto('intptr_t __stdcall MOUSEHOOKPROC(int nCode, uintptr_t wParam, void *lParam)')
  const SetWindowsHookExW = user32.func(
    'intptr_t __stdcall SetWindowsHookExW(int idHook, MOUSEHOOKPROC *lpfn, intptr_t hmod, uint32_t dwThreadId)'
  )
  const CallNextHookEx = user32.func(
    'intptr_t __stdcall CallNextHookEx(intptr_t hhk, int nCode, uintptr_t wParam, void *lParam)'
  )
  const UnhookWindowsHookEx = user32.func('bool __stdcall UnhookWindowsHookEx(intptr_t hhk)')
  const GetModuleHandleW = kernel32.func('intptr_t __stdcall GetModuleHandleW(str16 name)')

  let hook = 0
  const proc = koffi.register((nCode: number, wParam: number | bigint, lParam: unknown) => {
    if (nCode >= 0) {
      const msg = Number(wParam)
      // 第一时间跳过高频鼠标移动、左右键与滚轮，确保 0 性能损耗
      if (msg === WM_XBUTTONDOWN || msg === WM_XBUTTONUP || msg === WM_MBUTTONDOWN || msg === WM_MBUTTONUP) {
        const info = koffi.decode(lParam, MSLL)
        const injected = (info.flags & LLMHF_INJECTED) !== 0
        if (!injected) {
          const mapped = mapWinMouseMessage(msg, Number(info.mouseData))
          if (mapped) {
            mouseStatus.lastEventAt = Date.now()
            try {
              if (listener(mapped.vk, mapped.down)) return 1
            } catch (err) {
              console.error('mouse listener failed', err)
            }
          }
        }
      }
    }
    return CallNextHookEx(hook, nCode, wParam, lParam)
  }, koffi.pointer(MOUSEHOOKPROC))

  const install = (): boolean => {
    if (hook) {
      try {
        UnhookWindowsHookEx(hook)
      } catch {}
      hook = 0
    }
    hook = SetWindowsHookExW(WH_MOUSE_LL, proc, GetModuleHandleW(null), 0)
    if (!hook) {
      mouseStatus = { ...mouseStatus, active: false, lastError: 'SetWindowsHookExW(WH_MOUSE_LL) 返回 0' }
      return false
    }
    mouseStatus = {
      active: true,
      installs: mouseStatus.installs + 1,
      lastEventAt: mouseStatus.lastEventAt,
      lastError: null
    }
    return true
  }

  if (!install()) {
    koffi.unregister(proc)
    throw new Error(mouseStatus.lastError || 'SetWindowsHookEx(WH_MOUSE_LL) failed')
  }

  const reinstall = (): boolean => {
    try {
      return install()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      mouseStatus = { ...mouseStatus, active: false, lastError: msg }
      console.error('mouse hook reinstall failed', err)
      return false
    }
  }
  activeReinstall = reinstall
  powerMonitor.on('resume', reinstall)
  powerMonitor.on('unlock-screen', reinstall)

  return () => {
    if (activeReinstall === reinstall) activeReinstall = null
    powerMonitor.off('resume', reinstall)
    powerMonitor.off('unlock-screen', reinstall)
    if (hook) {
      try {
        UnhookWindowsHookEx(hook)
      } catch {}
    }
    hook = 0
    mouseStatus = { ...mouseStatus, active: false }
    koffi.unregister(proc)
  }
}
