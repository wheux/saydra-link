// 局域网与 USB 手机互联共享类型与 IPC 通道定义（main / preload / renderer 共用）
import type { FormulaOutputFormat, SubjectMode } from './speech-engine'

export const PHONE_MIC_ID = 'phone-lan' as const
export const DEFAULT_LAN_PORT = 48765
export const DEFAULT_LAN_DISCOVERY_PORT = 48766

// 四种模式共用已配对电脑与同一条 WSS 连接（v0.6.0 支持多台已配对设备同时在线协同）：
// - mic: 手机麦克风（Saydra 听写）
// - system_mic: 电脑通用麦克风（经虚拟音频线供游戏/Discord/会议软件使用，绝不触发 Saydra 识别或粘贴）
// - text: 传文字（仅传纯文本）
// - transfer: 剪贴板与文件互传 / 拍题识公式
export type PhoneMode = 'mic' | 'system_mic' | 'text' | 'transfer'
export type AudioPurpose = 'dictate' | 'system_mic'
export type AudioEncoding = 'pcm_s16le' | 'ima_adpcm'
export type SupportedSampleRate = 16000 | 24000 | 48000
export type RefineMode = 'raw' | 'ai' // 默认 'raw' 原样输出；'ai' 走原版 Saydra 大模型润色，失败降级原文
export type LanActivitySource = 'idle' | 'phone-audio' | 'phone-system-mic' | 'phone-text' | 'phone-transfer' | 'phone-ocr'
export type ConnectionTransport = 'lan' | 'usb'

export type TransferDirection = 'pc_to_phone' | 'phone_to_pc'
export type TransferKind = 'text' | 'image' | 'file'
export type TransferStatus = 'pending' | 'transferring' | 'done' | 'error'
export type TransferSource = 'clipboard' | 'manual' | 'share' | 'drag_drop' | 'ocr'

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
  isUsbTethering?: boolean
  isOverlayVpn?: boolean
  recommended: boolean
}

export interface UsbAdbDevice {
  serial: string
  state: 'device' | 'unauthorized' | 'offline' | 'other'
  model?: string
}

export interface UsbBridgeStatus {
  adbAvailable: boolean
  loopbackListening: boolean
  reverseActive: boolean
  port: number
  devices: UsbAdbDevice[]
  connectHint: string
  error?: string
}

export interface VirtualAudioDeviceInfo {
  deviceId: string
  label: string
  kind: 'audiooutput' | 'audioinput'
  isVirtualCable: boolean
}

export interface AudioDspFlags {
  aec?: boolean // 硬件回声消除 AcousticEchoCanceler
  ns?: boolean // 硬件环境降噪 NoiseSuppressor
  agc?: boolean // 硬件自动增益 AutomaticGainControl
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
  sampleRate?: number
  encoding?: AudioEncoding
  dsp?: AudioDspFlags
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
  isPrimary?: boolean
  transport?: ConnectionTransport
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
  kind: 'phone-audio' | 'phone-system-mic' | 'phone-text' | 'phone-ocr'
  at: number
  preview: string
  status: 'pasted' | 'manual_copy' | 'cancelled' | 'aborted' | 'empty' | 'error' | 'stopped'
}

export interface LanStatus {
  serverId: string
  enabled: boolean
  running: boolean
  tlsVersion?: string
  port: number
  discoveryPort?: number
  bindAddress: string
  bindInterfaceName: string
  loopbackListening?: boolean
  interfaces: LanNetworkInterface[]
  ips: string[]
  certFingerprint: string
  certShortCode: string
  primaryDeviceId?: string | null
  connectedDevice: PairedDevicePublic | null
  connectedDevices?: PairedDevicePublic[]
  devices: PairedDevicePublic[]
  activeSource: LanActivitySource
  phoneAudioLevel: number
  virtualMic: VirtualMicState
  usb?: UsbBridgeStatus
  lastActivity: LanLastActivity | null
  firewallCommand: string
  error?: string
}

// ---------- v0.6.0 拍题 / 截图 OCR + 数理化 LaTeX 公式识别直传 ----------

export type OcrStemDelivery = 'paste' | 'clipboard' | 'preview_only'

export interface OcrStemRequest {
  imageDataUrl?: string // data:image/png;base64,... 或纯 base64
  imagePath?: string // 本地文件路径（电脑端选择图片识别）
  fromClipboard?: boolean // 直接读取电脑当前剪贴板中的截图
  subject?: SubjectMode
  format?: FormulaOutputFormat // 'markdown' (默认推荐: 题干 + $...$ / $$...$$) | 'latex' | 'unicode'
  delivery?: OcrStemDelivery
  customPromptHint?: string
  sourceDeviceName?: string
}

export interface OcrStemResult {
  ok: boolean
  id: string
  text: string
  rawModelText?: string
  subject: SubjectMode
  format: FormulaOutputFormat
  deliveryStatus?: 'pasted' | 'copied' | 'preview' | 'error'
  modelUsed?: string
  elapsedMs: number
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
  setPrimaryDevice: 'lan:set-primary-device',
  usbRefresh: 'lan:usb-refresh',
  usbEnableReverse: 'lan:usb-enable-reverse',
  usbDisableReverse: 'lan:usb-disable-reverse',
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
  dropSendFiles: 'transfer:drop-send-files',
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
  draftMode: 'speech:draft-mode',
  draftPart: 'speech:draft-part',
  draftCompose: 'speech:draft-compose',
  retransform: 'speech:retransform',
  confirmPaste: 'speech:confirm-paste',
  rememberCorrection: 'speech:remember-correction',
  syncDictToPhone: 'speech:sync-dict-to-phone',
  listHotwordCapabilities: 'speech:hotword-caps',
  exportDictJson: 'speech:export-dict-json',
  importDictJson: 'speech:import-dict-json'
} as const

export const OCR_IPC = {
  recognize: 'ocr:recognize',
  pickAndRecognize: 'ocr:pick-and-recognize',
  getLastResult: 'ocr:get-last-result',
  resultChanged: 'ocr:result-changed'
} as const
