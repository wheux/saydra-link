// 粘贴前目标焦点校验器（严格白名单）：
// 无法确认当前焦点仍是录音开始时锁定的同一个可编辑输入框时，一律拦截自动粘贴，改为展示结果供手动复制。
import { winNotText } from './paste-check'
import type { FocusInfo } from './platform/helper'

export type FocusBlockReason = 'no_captured_target' | 'focus_changed' | 'not_editable' | 'no_focus' | 'unverifiable_target'

export interface FocusVerifyResult {
  allowed: boolean
  reason?: FocusBlockReason
  detail?: string
}

export interface FocusVerifyOptions {
  notText?: (f: FocusInfo) => boolean
}

/**
 * 校验当前前台焦点是否允许自动执行 Ctrl+V 粘贴。
 *
 * - audio 模式（手机麦克风）：
 *   1. 录音开始时必须成功捕获到可编辑目标输入框（captured 不能为 null / 密码框 / 非文本控件），否则禁止自动粘贴。
 *   2. 结束时当前焦点必须有效且可编辑。
 *   3. 必须能确认仍是“同一个进程 + 同一个窗口 + 同一个输入框控件”：
 *      - pid 必须同时存在且相等；
 *      - 若捕获或当前任一包含 hwnd，必须两者均存在且相等；
 *      - 优先比对 UIA runtimeId：只要两者都有 runtimeId，必须严格相等（即使同窗口同类型文本框，切框也会拦截）；
 *      - 若缺失 runtimeId，则要求同时有 hwnd 且 type、cls、rect（控件位置区域）均严格一致，否则视为无法确认，拦截转手动复制。
 *
 * - text 模式（传文字）：
 *   以用户点击「发到电脑」瞬间的当前前台焦点为准，当前焦点有效且可编辑即允许粘贴。
 */
export function verifyTargetFocus(
  kind: 'audio' | 'text',
  captured: FocusInfo | null,
  current: FocusInfo | null,
  opts: FocusVerifyOptions = {}
): FocusVerifyResult {
  const isNotText = opts.notText ?? winNotText

  // 1. audio 模式必须先确认录音开始时已锁定了有效的目标输入框
  if (kind === 'audio') {
    if (!captured) {
      return {
        allowed: false,
        reason: 'no_captured_target',
        detail: '录音开始时未捕获到目标输入框，已取消自动粘贴，请手动复制'
      }
    }
    if (captured.password || isNotText(captured)) {
      return {
        allowed: false,
        reason: 'no_captured_target',
        detail: `录音开始时的焦点不可编辑（${captured.type ?? '?'}/${captured.cls ?? '?'}），已取消自动粘贴`
      }
    }
  }

  // 2. 校验当前焦点存在且可编辑（current 为 null 说明焦点在 Saydra Link 自身、密码框或不可读取）
  if (!current) {
    return {
      allowed: false,
      reason: kind === 'audio' ? 'focus_changed' : 'no_focus',
      detail: '当前未聚焦到可输入窗口（或焦点位于 Saydra Link 自身），请手动复制'
    }
  }

  if (current.password) {
    return {
      allowed: false,
      reason: 'not_editable',
      detail: '当前焦点位于密码框，已跳过自动粘贴'
    }
  }

  if (isNotText(current)) {
    return {
      allowed: false,
      reason: 'not_editable',
      detail: `当前焦点控件不可编辑（${current.type ?? '?'}/${current.cls ?? '?'}）`
    }
  }

  // 3. audio 模式严格核验“仍是原输入框”
  if (kind === 'audio' && captured) {
    if (captured.pid === undefined || current.pid === undefined) {
      return {
        allowed: false,
        reason: 'unverifiable_target',
        detail: '缺少进程标识，无法确认仍是原输入框，请手动复制'
      }
    }
    if (captured.pid !== current.pid) {
      return {
        allowed: false,
        reason: 'focus_changed',
        detail: `目标应用已切换（pid ${captured.pid} -> ${current.pid}）`
      }
    }

    if (captured.hwnd === undefined || current.hwnd === undefined) {
      return {
        allowed: false,
        reason: 'unverifiable_target',
        detail: '缺少窗口句柄，无法确认仍是原窗口，请手动复制'
      }
    }
    if (captured.hwnd !== current.hwnd) {
      return {
        allowed: false,
        reason: 'focus_changed',
        detail: `目标窗口已切换（hwnd ${captured.hwnd} -> ${current.hwnd}）`
      }
    }

    if (captured.type !== current.type || captured.cls !== current.cls) {
      return {
        allowed: false,
        reason: 'focus_changed',
        detail: `目标控件已切换（${captured.type ?? '?'}/${captured.cls ?? '?'} -> ${current.type ?? '?'}/${current.cls ?? '?'}）`
      }
    }

    // 关键：同一窗口内切到另一个同类型文本框（如两个 Edit / Input）时，必须通过 runtimeId 或 rect 识别并拦截
    if (captured.runtimeId && current.runtimeId) {
      if (captured.runtimeId !== current.runtimeId) {
        return {
          allowed: false,
          reason: 'focus_changed',
          detail: '同一窗口内焦点已切换到另一个输入框，请手动复制'
        }
      }
      return { allowed: true }
    }

    // 任一侧缺少 runtimeId 时，必须同时具备 rect 且完全一致才视为同一控件，否则宁可不贴
    if (captured.rect && current.rect) {
      if (captured.rect !== current.rect) {
        return {
          allowed: false,
          reason: 'focus_changed',
          detail: '同一窗口内输入框位置已变化（疑似切换输入框），请手动复制'
        }
      }
      return { allowed: true }
    }

    return {
      allowed: false,
      reason: 'unverifiable_target',
      detail: '无法确认当前焦点与录音开始时为同一输入框，已转手动复制'
    }
  }

  return { allowed: true }
}
