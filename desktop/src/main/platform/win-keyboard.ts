// Windows 全局键盘钩子（Win32 WH_KEYBOARD_LL + koffi）：
// - 正确区分左 Alt (0xa4) / 右 Alt (0xa5) 与 AltGr 伪装左 Ctrl 键
// - 绝不在回调内执行耗时操作，防 Windows 超时静默卸载钩子
// - 监听休眠唤醒与锁屏解锁自动重建，同时支持状态诊断与手动重新初始化
import { powerMonitor } from 'electron'
import { createRequire } from 'node:module'
import type { KeyListener } from '.'

const require = createRequire(import.meta.url)

const WH_KEYBOARD_LL = 13
const WM_KEYDOWN = 0x100
const WM_SYSKEYDOWN = 0x104
const LLKHF_INJECTED = 0x10
const VK_LCONTROL = 0xa2
const ALTGR_FAKE_CTRL_SCAN = 0x21d // AltGr 布局在右 Alt 前注入的伪左 Ctrl 扫描码

export interface HookStatusInfo {
  active: boolean
  installs: number
  lastEventAt: number | null
  lastError: string | null
}

let kbStatus: HookStatusInfo = { active: false, installs: 0, lastEventAt: null, lastError: null }
let activeReinstall: (() => boolean) | null = null

export function getKeyboardHookStatus(): HookStatusInfo {
  return { ...kbStatus }
}

export function reinstallKeyboardHook(): boolean {
  return activeReinstall ? activeReinstall() : false
}

export function startKeyboardHook(listener: KeyListener): () => void {
  const koffi = require('koffi')
  const user32 = koffi.load('user32.dll')
  const kernel32 = koffi.load('kernel32.dll')
  const KBD = koffi.struct('KBDLLHOOKSTRUCT', {
    vkCode: 'uint32',
    scanCode: 'uint32',
    flags: 'uint32',
    time: 'uint32',
    dwExtraInfo: 'uintptr'
  })
  const HOOKPROC = koffi.proto('intptr_t __stdcall HOOKPROC(int nCode, uintptr_t wParam, void *lParam)')
  const SetWindowsHookExW = user32.func(
    'intptr_t __stdcall SetWindowsHookExW(int idHook, HOOKPROC *lpfn, intptr_t hmod, uint32_t dwThreadId)'
  )
  const CallNextHookEx = user32.func(
    'intptr_t __stdcall CallNextHookEx(intptr_t hhk, int nCode, uintptr_t wParam, void *lParam)'
  )
  const UnhookWindowsHookEx = user32.func('bool __stdcall UnhookWindowsHookEx(intptr_t hhk)')
  const GetModuleHandleW = kernel32.func('intptr_t __stdcall GetModuleHandleW(str16 name)')

  let hook = 0
  const proc = koffi.register((nCode: number, wParam: number | bigint, lParam: unknown) => {
    if (nCode >= 0) {
      const info = koffi.decode(lParam, KBD)
      const injected = (info.flags & LLKHF_INJECTED) !== 0
      const fakeCtrl = info.vkCode === VK_LCONTROL && info.scanCode === ALTGR_FAKE_CTRL_SCAN
      if (!injected && !fakeCtrl) {
        kbStatus.lastEventAt = Date.now()
        const msg = Number(wParam)
        try {
          if (listener(info.vkCode, msg === WM_KEYDOWN || msg === WM_SYSKEYDOWN)) return 1
        } catch (err) {
          console.error('key listener failed', err)
        }
      }
    }
    return CallNextHookEx(hook, nCode, wParam, lParam)
  }, koffi.pointer(HOOKPROC))

  const install = (): boolean => {
    if (hook) {
      try {
        UnhookWindowsHookEx(hook)
      } catch {}
      hook = 0
    }
    hook = SetWindowsHookExW(WH_KEYBOARD_LL, proc, GetModuleHandleW(null), 0)
    if (!hook) {
      kbStatus = { ...kbStatus, active: false, lastError: 'SetWindowsHookExW(WH_KEYBOARD_LL) 返回 0' }
      return false
    }
    kbStatus = {
      active: true,
      installs: kbStatus.installs + 1,
      lastEventAt: kbStatus.lastEventAt,
      lastError: null
    }
    return true
  }

  if (!install()) {
    koffi.unregister(proc)
    throw new Error(kbStatus.lastError || 'SetWindowsHookEx failed')
  }

  const reinstall = (): boolean => {
    try {
      return install()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      kbStatus = { ...kbStatus, active: false, lastError: msg }
      console.error('keyboard hook reinstall failed', err)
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
    kbStatus = { ...kbStatus, active: false }
    koffi.unregister(proc)
  }
}
