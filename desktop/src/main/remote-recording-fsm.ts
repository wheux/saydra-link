// 电脑 ⇄ Android 10 态远程录音同步状态机（纯 TypeScript，无 Electron 强依赖，可直接单元测试）
// 彻底解决以下问题：
// 1. 电脑按下 Alt / 鼠标侧键后不再调用 refuseStart() 提前复位键盘状态机；
// 2. 每次远程录音分配独立 triggerId，严格过滤旧会话滞后消息；
// 3. 支持快速按下松开（awaiting_phone_ack 期间记下 pendingStop / pendingCancel，手机确认后立即执行）；
// 4. 等待手机确认超时（默认 4s）或手机返回明确失败原因（模式不对/无权限/后台受限/未连接）时自动复位并清晰提示；
// 5. 手机主动停止、取消或断线时同步恢复电脑端状态与键鼠状态机，绝不卡死。
import { randomUUID } from 'node:crypto'
import type { RecordingLifecycleState } from '../shared/keys'

export interface RemoteAckPayload {
  triggerId: string
  action: 'start' | 'stop' | 'cancel'
  ok: boolean
  reason?: string
  detail?: string
}

export interface RemoteRecordingFsmDeps {
  isPhoneConnected: () => boolean
  sendTrigger: (action: 'start' | 'stop' | 'cancel', triggerId: string, reason?: string) => boolean
  onStateChange?: (state: RecordingLifecycleState, meta?: { triggerId?: string | null; reason?: string }) => void
  onErrorNotice: (title: string, description: string) => void
  onForceResetInputMachine: () => void
  ackTimeoutMs?: number
}

const DEFAULT_ACK_TIMEOUT_MS = 4_000

export function createRemoteRecordingFsm(deps: RemoteRecordingFsmDeps) {
  let state: RecordingLifecycleState = 'idle'
  let activeTriggerId: string | null = null
  let activeSessionId: string | null = null
  let pendingPostAck: 'stop' | 'cancel' | null = null
  let ackTimer: ReturnType<typeof setTimeout> | undefined
  let lastFailureReason: string | null = null
  const ackTimeoutMs = deps.ackTimeoutMs ?? DEFAULT_ACK_TIMEOUT_MS

  const clearAckTimer = () => {
    clearTimeout(ackTimer)
    ackTimer = undefined
  }

  const transition = (next: RecordingLifecycleState, reason?: string) => {
    state = next
    deps.onStateChange?.(next, { triggerId: activeTriggerId, reason })
  }

  const failAndReset = (title: string, detail: string) => {
    clearAckTimer()
    lastFailureReason = detail
    activeTriggerId = null
    activeSessionId = null
    pendingPostAck = null
    transition('error', detail)
    deps.onForceResetInputMachine()
    deps.onErrorNotice(title, detail)
    transition('idle')
  }

  return {
    get state(): RecordingLifecycleState {
      return state
    },
    get activeTriggerId(): string | null {
      return activeTriggerId
    },
    get activeSessionId(): string | null {
      return activeSessionId
    },
    get lastFailureReason(): string | null {
      return lastFailureReason
    },
    isActive(): boolean {
      return (
        state === 'requesting_start' ||
        state === 'awaiting_phone_ack' ||
        state === 'recording' ||
        state === 'requesting_stop' ||
        state === 'recognizing' ||
        state === 'polishing'
      )
    },

    /** 电脑快捷键/鼠标侧键/浮条请求手机开始录音 */
    requestStart(): { ok: boolean; triggerId?: string; reason?: string } {
      if (this.isActive()) {
        return { ok: false, reason: '已有正在进行的手机录音或识别任务，请稍候' }
      }
      if (!deps.isPhoneConnected()) {
        const msg = '手机未连接到电脑（请打开手机 Saydra Link 保持局域网在线；为保护蓝牙耳机音质，绝不自动切回蓝牙耳机麦克风）'
        failAndReset('手机麦克风未连接', msg)
        return { ok: false, reason: msg }
      }

      const tid = randomUUID()
      activeTriggerId = tid
      activeSessionId = null
      pendingPostAck = null
      lastFailureReason = null
      transition('requesting_start')

      const sent = deps.sendTrigger('start', tid)
      if (!sent) {
        failAndReset('发送远程启动指令失败', '局域网连接已断开，未能通知手机启动录音')
        return { ok: false, reason: '发送失败' }
      }

      transition('awaiting_phone_ack')
      clearAckTimer()
      ackTimer = setTimeout(() => {
        if (activeTriggerId === tid && state === 'awaiting_phone_ack') {
          failAndReset(
            '等待手机启动录音超时',
            '手机在 4 秒内未确认开始录音。请确认手机 Saydra Link 位于前台、处于「听写」模式且已授予麦克风权限。'
          )
        }
      }, ackTimeoutMs)

      return { ok: true, triggerId: tid }
    },

    /** 电脑端松开快捷键或再次点击：请求停止录音 */
    requestStop(): boolean {
      if (state === 'awaiting_phone_ack' || state === 'requesting_start') {
        // 快按快松：手机还没确认启动完毕，挂起停止意图，确认后立刻停止
        pendingPostAck = 'stop'
        return true
      }
      if (state !== 'recording' || !activeTriggerId) return false
      transition('requesting_stop')
      const sent = deps.sendTrigger('stop', activeTriggerId)
      if (!sent) {
        failAndReset('停止手机录音失败', '连接已断开，手机停止指令未能送达')
        return false
      }
      return true
    },

    /** 电脑端按 Esc 或系统快捷键冲突：请求取消录音 */
    requestCancel(reason = 'pc_cancel'): boolean {
      if (state === 'awaiting_phone_ack' || state === 'requesting_start') {
        pendingPostAck = 'cancel'
        if (activeTriggerId) deps.sendTrigger('cancel', activeTriggerId, reason)
        clearAckTimer()
        activeTriggerId = null
        activeSessionId = null
        transition('cancelled', reason)
        transition('idle')
        return true
      }
      if (state === 'recording' || state === 'requesting_stop') {
        if (activeTriggerId) deps.sendTrigger('cancel', activeTriggerId, reason)
        clearAckTimer()
        activeTriggerId = null
        activeSessionId = null
        pendingPostAck = null
        transition('cancelled', reason)
        transition('idle')
        return true
      }
      return false
    },

    /** 收到手机端回传的 remote.ack 明确确认或拒绝 */
    onPhoneAck(ack: RemoteAckPayload): void {
      if (!ack.triggerId || (activeTriggerId && ack.triggerId !== activeTriggerId)) {
        // 严格过滤旧会话滞后消息，不干扰当前会话
        return
      }
      if (ack.action === 'start') {
        clearAckTimer()
        if (!ack.ok) {
          const title =
            ack.reason === 'wrong_mode'
              ? '手机当前不在「听写」模式'
              : ack.reason === 'permission_denied'
                ? '手机缺少麦克风权限'
                : ack.reason === 'background_restricted'
                  ? '手机处于后台或锁屏，受系统限制无法远程开麦'
                  : '手机未能启动录音'
          failAndReset(title, ack.detail || '请打开手机 Saydra Link 确认麦克风权限与当前模式后重试。')
          return
        }
        transition('recording')
        if (pendingPostAck === 'cancel') {
          const tid = activeTriggerId
          pendingPostAck = null
          if (tid) deps.sendTrigger('cancel', tid, 'early_cancel')
          activeTriggerId = null
          activeSessionId = null
          transition('cancelled', 'early_cancel')
          deps.onForceResetInputMachine()
          transition('idle')
        } else if (pendingPostAck === 'stop') {
          const tid = activeTriggerId
          pendingPostAck = null
          transition('requesting_stop')
          if (tid) deps.sendTrigger('stop', tid, 'early_stop')
        }
      }
    },

    /** 手机发来 audio.start（无论由电脑快捷键触发还是用户在手机上直接点击） */
    onPhoneAudioStarted(sessionId: string, triggerId?: string): void {
      clearAckTimer()
      if (triggerId && activeTriggerId && triggerId !== activeTriggerId) {
        // 新会话接管
        activeTriggerId = triggerId
      } else if (!activeTriggerId) {
        activeTriggerId = triggerId || sessionId
      }
      activeSessionId = sessionId
      transition('recording')
      if (pendingPostAck === 'cancel') {
        const tid = activeTriggerId
        pendingPostAck = null
        if (tid) deps.sendTrigger('cancel', tid, 'early_cancel')
      } else if (pendingPostAck === 'stop') {
        const tid = activeTriggerId
        pendingPostAck = null
        transition('requesting_stop')
        if (tid) deps.sendTrigger('stop', tid, 'early_stop')
      }
    },

    /** 手机主动停止或结束发送音频 → 进入识别阶段 */
    onRecognizing(sessionId: string): void {
      if (activeSessionId && sessionId !== activeSessionId) return
      clearAckTimer()
      pendingPostAck = null
      deps.onForceResetInputMachine()
      transition('recognizing')
    },

    /** 识别完成进入润色阶段 */
    onPolishing(): void {
      if (state === 'recognizing') transition('polishing')
    },

    /** 整条语音处理完成 */
    onCompleted(): void {
      clearAckTimer()
      activeTriggerId = null
      activeSessionId = null
      pendingPostAck = null
      transition('completed')
      deps.onForceResetInputMachine()
      transition('idle')
    },

    /** 手机取消录音或断线中断 */
    onPhoneCancelledOrDisconnected(reason: string): void {
      clearAckTimer()
      const wasWaiting = state === 'awaiting_phone_ack' || state === 'requesting_start'
      activeTriggerId = null
      activeSessionId = null
      pendingPostAck = null
      if (wasWaiting) {
        lastFailureReason = reason
        transition('error', reason)
      } else {
        transition('cancelled', reason)
      }
      deps.onForceResetInputMachine()
      transition('idle')
    }
  }
}

export type RemoteRecordingFsm = ReturnType<typeof createRemoteRecordingFsm>
