// 局域网手机互联共享类型与 IPC 通道定义（main / preload / renderer 共用）

export const PHONE_MIC_ID = 'phone-lan' as const
export const DEFAULT_LAN_PORT = 48765
export const DEFAULT_LAN_DISCOVERY_PORT = 48766

// 三种模式共用已配对电脑与同一条 WSS 连接：
// - mic: 手机麦克风（Saydra 听写）
// - system_mic: 电脑通用麦克风（经虚拟音频线供游戏/Discord/会议软件使用，绝不触发 Saydra 识别或粘贴）
// - text: 传文字（仅传纯文本）
export type PhoneMode = 'mic' | 'system_mic' | 'text' | 'transfer'
export type AudioPurpose = 'dictate' | 'system_mic'
export type RefineMode = 'raw' | 'ai' // 默认 'raw' 原样输出；'ai' 走原版 Saydra 大模型润色，失败降级原文
export type LanActivitySource = 'idle' | 'phone-audio' | 'phone-system-mic' | 'phone-text' | 'phone-transfer'

export type TransferDirection = 'pc_to_phone' | 'phone_to_pc'
export type TransferKind = 'text' | 'image' | 'file'
export type TransferStatus = 'pending' | 'transferring' | 'done' | 'error'
export type TransferSource = 'clipboard' | 'manual' | 'share'

export interface TransferItem {
  id: string
  direction: TransferDirection
  kind: TransferKind
  status: TransferStatus
  createdAt: number
  updatedAt: number
  deviceId?: string
  deviceName?: string
  text?: string
  fileName?: string
  mimeType?: string
  size?: number
  transferredBytes?: number
  localPath?: string
  previewDataUrl?: string
  source?: TransferSource
  error?: string
}

export interface TransferState {
  clipboardSyncEnabled: boolean
  receiveDir: string
  defaultReceiveDir?: string
  activeCount: number
  items: TransferItem[]
}

export interface LanNetworkInterface {
  name: string
  ip: string
  isVirtual: boolean
  isLoopback: boolean
  recommended: boolean
}

export interface VirtualAudioDeviceInfo {
  deviceId: string
  label: string
  kind: 'audiooutput' | 'audioinput'
  isVirtualCable: boolean
}

export interface VirtualMicState {
  // Windows 写入端（虚拟播放端，如 CABLE Input (VB-Audio Virtual Cable)）
  sinkDeviceId: string
  sinkLabel: string
  // 供游戏/会议软件选择的虚拟录音端（如 CABLE Output (VB-Audio Virtual Cable)）
  pairedInputLabel: string
  virtualCableDetected: boolean
  streaming: boolean
  muted: boolean
  bufferMs: number
  underruns: number
  overruns: number
  error?: string
}

export interface PairedDevicePublic {
  id: string
  name: string
  androidVersion?: string
  appVersion?: string
  pairedAt: number
  lastSeenAt: number
  connected: boolean
  mode?: PhoneMode
}

export interface ActivePairingSession {
  pairId: string
  code: string
  expiresAt: number
  qrDataUrl: string
  payloadJson: string
  ips: string[]
  port: number
  certFingerprint: string
  certShortCode: string
  pcName: string
}

export interface LanLastActivity {
  kind: 'phone-audio' | 'phone-system-mic' | 'phone-text'
  at: number
  preview: string
  status: 'pasted' | 'manual_copy' | 'cancelled' | 'aborted' | 'empty' | 'error' | 'stopped'
}

export interface LanStatus {
  serverId: string
  enabled: boolean
  running: boolean
  port: number
  bindAddress: string
  bindInterfaceName: string
  interfaces: LanNetworkInterface[]
  ips: string[]
  certFingerprint: string
  certShortCode: string
  connectedDevice: PairedDevicePublic | null
  devices: PairedDevicePublic[]
  activeSource: LanActivitySource
  phoneAudioLevel: number
  virtualMic: VirtualMicState
  lastActivity: LanLastActivity | null
  firewallCommand: string
  error?: string
}

export const LAN_IPC = {
  getStatus: 'lan:get-status',
  statusChanged: 'lan:status-changed',
  setEnabled: 'lan:set-enabled',
  setBindAddress: 'lan:set-bind-address',
  refreshInterfaces: 'lan:refresh-interfaces',
  createPairing: 'lan:create-pairing',
  cancelPairing: 'lan:cancel-pairing',
  revokeDevice: 'lan:revoke-device',
  audioLevel: 'lan:audio-level',
  // 电脑通用麦克风（虚拟音频端点输出）
  vmicSetSink: 'vmic:set-sink',
  vmicSetMuted: 'vmic:set-muted',
  vmicOpenSoundSettings: 'vmic:open-sound-settings',
  // main <-> renderer (vmic-sink 音频输出器)
  vmicStart: 'vmic:start',
  vmicPcm: 'vmic:pcm',
  vmicStop: 'vmic:stop',
  vmicStats: 'vmic:stats',
  vmicDevicesReport: 'vmic:devices-report'
} as const

export const TRANSFER_IPC = {
  getState: 'transfer:get-state',
  stateChanged: 'transfer:state-changed',
  setClipboardSync: 'transfer:set-clipboard-sync',
  sendText: 'transfer:send-text',
  sendFiles: 'transfer:send-files',
  pickAndSendFiles: 'transfer:pick-and-send-files',
  retryItem: 'transfer:retry-item',
  deleteItem: 'transfer:delete-item',
  clearItems: 'transfer:clear-items',
  copyItemText: 'transfer:copy-item-text',
  openFile: 'transfer:open-file',
  revealFile: 'transfer:reveal-file',
  openReceiveDir: 'transfer:open-receive-dir',
  chooseReceiveDir: 'transfer:choose-receive-dir',
  resetReceiveDir: 'transfer:reset-receive-dir',
  readImagePreview: 'transfer:read-image-preview'
} as const

export const CLIPBOARD_IPC = {
  list: 'clip:list',
  stats: 'clip:stats',
  changed: 'clip:changed',
  copyAndPaste: 'clip:copy-and-paste',
  copyOnly: 'clip:copy-only',
  sendToPhone: 'clip:send-to-phone',
  sendCurrentToPhone: 'clip:send-current-to-phone',
  toggleFavorite: 'clip:toggle-favorite',
  togglePinned: 'clip:toggle-pinned',
  deleteIds: 'clip:delete-ids',
  clearHistory: 'clip:clear-history',
  cleanCache: 'clip:clean-cache',
  saveImageAs: 'clip:save-image-as',
  readImage: 'clip:read-image',
  pauseSync: 'clip:pause-sync',
  resumeSync: 'clip:resume-sync',
  getConfig: 'clip:get-config',
  saveConfig: 'clip:save-config',
  openPanel: 'clip:open-panel',
  closePanel: 'clip:close-panel'
} as const

export const SPEECH_IPC = {
  getConfig: 'speech:get-config',
  saveConfig: 'speech:save-config',
  configChanged: 'speech:config-changed',
  getLastResult: 'speech:get-last-result',
  resultChanged: 'speech:result-changed',
  retransform: 'speech:retransform',
  confirmPaste: 'speech:confirm-paste',
  rememberCorrection: 'speech:remember-correction',
  syncDictToPhone: 'speech:sync-dict-to-phone',
  listHotwordCapabilities: 'speech:hotword-caps',
  exportDictJson: 'speech:export-dict-json',
  importDictJson: 'speech:import-dict-json'
} as const
