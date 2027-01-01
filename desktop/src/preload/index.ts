import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { LiveText } from '../shared/live-text'
import type {
  AnswerPayload,
  AsrUsageStats,
  BailianAsrModel,
  BailianModelMeta,
  BarActionName,
  BarAlert,
  BarView,
  PcmSource,
  PublicSettings,
  RecordingRequest,
  SettingsInput,
  TestResult,
  TryRefineResult,
  RefineProvider,
  VoiceStats
} from '../shared/types'
import type { ShortcutConfigV2, ShortcutDiagnostics } from '../shared/keys'
import { IPC } from '../shared/types'
import {
  CLIPBOARD_IPC,
  LAN_IPC,
  OCR_IPC,
  SPEECH_IPC,
  TRANSFER_IPC,
  type ActivePairingSession,
  type LanStatus,
  type OcrStemRequest,
  type OcrStemResult,
  type TransferItem,
  type TransferState,
  type UsbBridgeStatus,
  type VirtualAudioDeviceInfo
} from '../shared/lan-types'
import type { ModelHotwordCapability } from '../shared/hotwords'
import type { FormulaOutputFormat, SubjectDictRule, SubjectMode } from '../shared/speech-engine'
import type {
  ClipboardCacheStats,
  ClipboardHistoryItem,
  ClipboardQuery,
  SpeechResultSnapshot,
  SubjectSpeechConfig,
  UniversalClipboardConfig
} from '../shared/v050-types'
import {
  HUB,
  type AppInfo,
  type CaptureResult,
  type DictSource,
  type DictWord,
  type HistoryItem,
  type HistoryTab,
  type HomeStats,
  type HubChange,
  type HubRoute,
  type MacPermission,
  type MacPermissions,
  type ShortcutTarget,
  type UpdateState
} from '../shared/hub'

type Result = { ok: boolean; message: string }

const on = (channel: string, cb: (...args: any[]) => void) => {
  ipcRenderer.on(channel, (_e, ...args) => cb(...args))
}

const api = {
  // floating bar
  onStartRecording: (cb: (req: RecordingRequest) => void) => on(IPC.startRecording, cb),
  onStopRecording: (cb: (playCue: boolean) => void) => on(IPC.stopRecording, cb),
  onPlayStopCue: (cb: () => void) => on(IPC.playStopCue, cb),
  onCancelRecording: (cb: () => void) => on(IPC.cancelRecording, cb),
  onResendCancelled: (cb: () => void) => on(IPC.resendCancelled, cb),
  onView: (cb: (view: BarView) => void) => on(IPC.setView, cb),
  onAlert: (cb: (alert: BarAlert) => void) => on(IPC.showAlert, cb),
  onClearAlert: (cb: (id: string | null) => void) => on(IPC.clearAlert, cb),
  sendRecording: (audio: ArrayBuffer, mimeType: string, voice: VoiceStats, pcm: Float32Array | null, pcmSource?: PcmSource) =>
    ipcRenderer.send(IPC.recordingDone, audio, mimeType, voice, pcm, pcmSource),
  sendRecordingFailed: (message: string) => ipcRenderer.send(IPC.recordingFailed, message),
  sendAction: (action: BarActionName) => ipcRenderer.send(IPC.barAction, action),
  setInteractive: (interactive: boolean) => ipcRenderer.send(IPC.barInteractive, interactive),
  setHitRects: (rects: number[][]) => ipcRenderer.send(IPC.barHitRects, rects),
  onDecodeAudio: (cb: (reqId: string, audio: ArrayBuffer) => void) => on(IPC.decodeAudio, cb),
  sendDecoded: (reqId: string, pcm: Float32Array | null) => ipcRenderer.send(IPC.decodedAudio, reqId, pcm),
  translateTo: (code: string) => ipcRenderer.send(IPC.translateTo, code),
  onShowIdleBar: (cb: (show: boolean) => void) => on(IPC.showIdleBar, cb),
  sendLivePcm: (seq: number, pcm: Float32Array) => ipcRenderer.send(IPC.livePcm, seq, pcm),
  onLiveText: (cb: (text: LiveText) => void) => on(IPC.liveText, cb),
  // Electron 32+/44 安全解析拖拽文件真实本地路径
  resolveDroppedFilePaths: (files: File[]): string[] => {
    const out: string[] = []
    for (const f of Array.isArray(files) ? files : []) {
      if (!f) continue
      const p =
        typeof webUtils?.getPathForFile === 'function'
          ? webUtils.getPathForFile(f)
          : ((f as unknown as { path?: string }).path ?? '')
      if (p) out.push(p)
    }
    return out
  },
  // answer card
  onCardShow: (cb: (payload: AnswerPayload) => void) => on(IPC.cardShow, cb),
  cardPayload: (): Promise<AnswerPayload | null> => ipcRenderer.invoke(IPC.cardPayload),
  closeCard: () => ipcRenderer.send(IPC.cardClose),
  resizeCard: (height: number) => ipcRenderer.send(IPC.cardResize, height),
  copyText: (text: string): Promise<void> => ipcRenderer.invoke(IPC.copyText, text),
  // settings
  getSettings: (): Promise<PublicSettings> => ipcRenderer.invoke(IPC.getSettings),
  saveSettings: (input: SettingsInput): Promise<void> => ipcRenderer.invoke(IPC.saveSettings, input),
  testConnection: (apiKey?: string): Promise<TestResult> => ipcRenderer.invoke(IPC.testConnection, apiKey),
  testCustom: (baseUrl: string, apiKey?: string, serviceId?: string): Promise<TestResult> =>
    ipcRenderer.invoke(IPC.testCustom, baseUrl, apiKey, serviceId),
  testBailian: (apiKey?: string, model?: BailianAsrModel): Promise<TestResult> =>
    ipcRenderer.invoke(IPC.testBailian, apiKey, model),
  testBailianRecognize: (pcm: Float32Array, apiKey?: string, model?: BailianAsrModel): Promise<TestResult> =>
    ipcRenderer.invoke(IPC.testBailianRecognize, pcm, apiKey, model),
  listBailianModels: (): Promise<BailianModelMeta[]> => ipcRenderer.invoke(IPC.listBailianModels),
  getAsrUsageStats: (): Promise<AsrUsageStats> => ipcRenderer.invoke(IPC.getAsrUsageStats),
  resetAsrUsageStats: (): Promise<AsrUsageStats> => ipcRenderer.invoke(IPC.resetAsrUsageStats),
  testSiliconflow: (apiKey?: string): Promise<TestResult> => ipcRenderer.invoke(IPC.testSiliconflow, apiKey),
  tryRefine: (provider: RefineProvider, serviceId?: string): Promise<TryRefineResult> =>
    ipcRenderer.invoke(IPC.tryRefine, provider, serviceId),
  openExternal: (url: string): Promise<void> => ipcRenderer.invoke(IPC.openExternal, url),
  // hub
  onHubChanged: (cb: (change: HubChange) => void) => on(HUB.changed, cb),
  onNavigate: (cb: (route: HubRoute) => void) => on(HUB.navigate, cb),
  stats: (): Promise<HomeStats> => ipcRenderer.invoke(HUB.stats),
  historyList: (tab: HistoryTab, offset: number, limit: number): Promise<HistoryItem[]> =>
    ipcRenderer.invoke(HUB.historyList, tab, offset, limit),
  historyDelete: (id: string): Promise<void> => ipcRenderer.invoke(HUB.historyDelete, id),
  historyDeleteAll: (): Promise<void> => ipcRenderer.invoke(HUB.historyDeleteAll),
  historyRetry: (id: string): Promise<string | null> => ipcRenderer.invoke(HUB.historyRetry, id),
  historySaveAudio: (id: string): Promise<Result> => ipcRenderer.invoke(HUB.historySaveAudio, id),
  historyAnswer: (id: string): Promise<void> => ipcRenderer.invoke(HUB.historyAnswer, id),
  dictList: (query: string, source: DictSource | null): Promise<DictWord[]> =>
    ipcRenderer.invoke(HUB.dictList, query, source),
  dictAdd: (term: string, heardAs: string[]): Promise<Result> => ipcRenderer.invoke(HUB.dictAdd, term, heardAs),
  dictUpdate: (id: number, term: string, heardAs: string[]): Promise<Result> =>
    ipcRenderer.invoke(HUB.dictUpdate, id, term, heardAs),
  dictDelete: (ids: number[]): Promise<number> => ipcRenderer.invoke(HUB.dictDelete, ids),
  dictImport: (): Promise<Result> => ipcRenderer.invoke(HUB.dictImport),
  appInfo: (): Promise<AppInfo> => ipcRenderer.invoke(HUB.appInfo),
  openDataDir: (): Promise<void> => ipcRenderer.invoke(HUB.openDataDir),
  chooseDataDir: (): Promise<Result & { canceled?: boolean; dataDir?: string }> =>
    ipcRenderer.invoke(HUB.chooseDataDir),
  resetDataDir: (): Promise<Result & { dataDir?: string }> => ipcRenderer.invoke(HUB.resetDataDir),
  copyDiagnostics: (): Promise<void> => ipcRenderer.invoke(HUB.copyDiagnostics),
  captureShortcut: (target: ShortcutTarget): Promise<CaptureResult> => ipcRenderer.invoke(HUB.captureShortcut, target),
  captureShortcutEntry: (entryId?: string): Promise<CaptureResult> =>
    ipcRenderer.invoke(HUB.captureShortcutEntry, entryId),
  cancelCapture: (): Promise<void> => ipcRenderer.invoke(HUB.cancelCapture),
  getShortcutConfigV2: (): Promise<ShortcutConfigV2> => ipcRenderer.invoke(HUB.getShortcutConfigV2),
  saveShortcutConfigV2: (cfg: ShortcutConfigV2): Promise<ShortcutConfigV2> =>
    ipcRenderer.invoke(HUB.saveShortcutConfigV2, cfg),
  applyShortcutPreset: (preset: 'recommended_mouse_alt' | 'default_keyboard'): Promise<ShortcutConfigV2> =>
    ipcRenderer.invoke(HUB.applyShortcutPreset, preset),
  getShortcutDiagnostics: (): Promise<ShortcutDiagnostics> => ipcRenderer.invoke(HUB.getShortcutDiagnostics),
  reinitInputHooks: (): Promise<Result> => ipcRenderer.invoke(HUB.reinitInputHooks),
  setMouseTestMode: (enabled: boolean) => ipcRenderer.send(HUB.setMouseTestMode, enabled),
  onMouseTestEvent: (cb: (ev: { vk: number; name: string; down: boolean; at: number }) => void) =>
    on(HUB.mouseTestEvent, cb),
  permissions: (): Promise<MacPermissions | null> => ipcRenderer.invoke(HUB.permissions),
  grantPermission: (kind: MacPermission): Promise<void> => ipcRenderer.invoke(HUB.grantPermission, kind),
  relaunch: (): Promise<void> => ipcRenderer.invoke(HUB.relaunch),
  updateState: (): Promise<UpdateState> => ipcRenderer.invoke(HUB.updateState),
  updateCheck: (): Promise<void> => ipcRenderer.invoke(HUB.updateCheck),
  updateInstall: (): Promise<void> => ipcRenderer.invoke(HUB.updateInstall),
  windowsListening: process.platform === 'win32',
  listening: (action: 'study' | 'daily') => ipcRenderer.send(HUB.listening, action),
  dimTitleBar: (dim: boolean) => ipcRenderer.send(HUB.dimTitleBar, dim),
  onUpdateChanged: (cb: (s: UpdateState) => void) => on(HUB.updateChanged, cb),
  // LAN & USB 手机互联（v0.6.0 支持多设备并发在线与 USB 有线直连）
  watchMicStatus: (cb: (s: LanStatus) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, status: LanStatus) => cb(status)
    ipcRenderer.on(LAN_IPC.statusChanged, listener)
    return () => { ipcRenderer.removeListener(LAN_IPC.statusChanged, listener) }
  },
  lanGetStatus: (): Promise<LanStatus> => ipcRenderer.invoke(LAN_IPC.getStatus),
  onLanStatus: (cb: (s: LanStatus) => void) => on(LAN_IPC.statusChanged, cb),
  lanSetEnabled: (enabled: boolean): Promise<LanStatus> => ipcRenderer.invoke(LAN_IPC.setEnabled, enabled),
  lanSetBindAddress: (ip: string): Promise<LanStatus> => ipcRenderer.invoke(LAN_IPC.setBindAddress, ip),
  lanRefreshInterfaces: (): Promise<LanStatus> => ipcRenderer.invoke(LAN_IPC.refreshInterfaces),
  lanCreatePairing: (): Promise<ActivePairingSession> => ipcRenderer.invoke(LAN_IPC.createPairing),
  lanCancelPairing: (): Promise<void> => ipcRenderer.invoke(LAN_IPC.cancelPairing),
  lanRevokeDevice: (deviceId: string): Promise<boolean> => ipcRenderer.invoke(LAN_IPC.revokeDevice, deviceId),
  lanSetPrimaryDevice: (deviceId: string): Promise<LanStatus> =>
    ipcRenderer.invoke(LAN_IPC.setPrimaryDevice, deviceId),
  lanUsbRefresh: (): Promise<UsbBridgeStatus | null> => ipcRenderer.invoke(LAN_IPC.usbRefresh),
  lanUsbEnableReverse: (serial?: string): Promise<UsbBridgeStatus | null> =>
    ipcRenderer.invoke(LAN_IPC.usbEnableReverse, serial),
  lanUsbDisableReverse: (): Promise<UsbBridgeStatus | null> => ipcRenderer.invoke(LAN_IPC.usbDisableReverse),
  onLanAudioLevel: (cb: (level: number) => void) => on(LAN_IPC.audioLevel, cb),
  // 电脑通用麦克风（虚拟音频端点输出，支持 16k/24k/48kHz 宽频）
  vmicSetSink: (deviceId: string, label: string): Promise<LanStatus> =>
    ipcRenderer.invoke(LAN_IPC.vmicSetSink, deviceId, label),
  vmicSetMuted: (muted: boolean): Promise<LanStatus> => ipcRenderer.invoke(LAN_IPC.vmicSetMuted, muted),
  vmicOpenSoundSettings: (): Promise<void> => ipcRenderer.invoke(LAN_IPC.vmicOpenSoundSettings),
  onVmicStart: (cb: (payload: { sinkDeviceId: string; muted: boolean; sampleRate?: number }) => void) =>
    on(LAN_IPC.vmicStart, cb),
  onVmicPcm: (cb: (pcm: Float32Array) => void) => on(LAN_IPC.vmicPcm, cb),
  onVmicStop: (cb: () => void) => on(LAN_IPC.vmicStop, cb),
  onVmicMuted: (cb: (muted: boolean) => void) => on(LAN_IPC.vmicSetMuted, cb),
  sendVmicStats: (stats: { bufferMs: number; underruns: number; overruns: number; error?: string }) =>
    ipcRenderer.send(LAN_IPC.vmicStats, stats),
  sendVmicDevices: (devices: VirtualAudioDeviceInfo[]) => ipcRenderer.send(LAN_IPC.vmicDevicesReport, devices),
  // 剪贴板与文件双向互传 + 悬浮条拖拽快传
  transferGetState: (): Promise<TransferState | null> => ipcRenderer.invoke(TRANSFER_IPC.getState),
  onTransferState: (cb: (s: TransferState) => void) => on(TRANSFER_IPC.stateChanged, cb),
  transferSetClipboardSync: (enabled: boolean): Promise<TransferState | null> =>
    ipcRenderer.invoke(TRANSFER_IPC.setClipboardSync, enabled),
  transferSendText: (text: string): Promise<TransferItem> => ipcRenderer.invoke(TRANSFER_IPC.sendText, text),
  transferSendFiles: (filePaths: string[]): Promise<TransferItem[]> =>
    ipcRenderer.invoke(TRANSFER_IPC.sendFiles, filePaths),
  transferDropSendFiles: (filePaths: string[]): Promise<{ ok: boolean; count: number; message: string }> =>
    ipcRenderer.invoke(TRANSFER_IPC.dropSendFiles, filePaths),
  transferPickAndSendFiles: (): Promise<TransferItem[]> => ipcRenderer.invoke(TRANSFER_IPC.pickAndSendFiles),
  transferRetryItem: (id: string): Promise<TransferItem> => ipcRenderer.invoke(TRANSFER_IPC.retryItem, id),
  transferDeleteItem: (id: string): Promise<boolean> => ipcRenderer.invoke(TRANSFER_IPC.deleteItem, id),
  transferClearItems: (): Promise<void> => ipcRenderer.invoke(TRANSFER_IPC.clearItems),
  transferCopyItemText: (text: string): Promise<void> => ipcRenderer.invoke(TRANSFER_IPC.copyItemText, text),
  transferOpenFile: (id: string): Promise<Result> => ipcRenderer.invoke(TRANSFER_IPC.openFile, id),
  transferRevealFile: (id: string): Promise<Result> => ipcRenderer.invoke(TRANSFER_IPC.revealFile, id),
  transferOpenReceiveDir: (): Promise<void> => ipcRenderer.invoke(TRANSFER_IPC.openReceiveDir),
  transferChooseReceiveDir: (): Promise<{ ok: boolean; canceled?: boolean; message?: string; state?: TransferState }> =>
    ipcRenderer.invoke(TRANSFER_IPC.chooseReceiveDir),
  transferResetReceiveDir: (): Promise<TransferState | null> => ipcRenderer.invoke(TRANSFER_IPC.resetReceiveDir),
  transferReadImagePreview: (id: string): Promise<string | null> =>
    ipcRenderer.invoke(TRANSFER_IPC.readImagePreview, id),
  // v0.5.0 万能剪贴板
  clipboardList: (query?: ClipboardQuery): Promise<ClipboardHistoryItem[]> =>
    ipcRenderer.invoke(CLIPBOARD_IPC.list, query),
  clipboardStats: (): Promise<ClipboardCacheStats | null> => ipcRenderer.invoke(CLIPBOARD_IPC.stats),
  onClipboardChanged: (cb: () => void) => on(CLIPBOARD_IPC.changed, cb),
  onClipboardOpenPanel: (cb: () => void) => on(CLIPBOARD_IPC.openPanel, cb),
  clipboardCopyOnly: (id: string): Promise<boolean> => ipcRenderer.invoke(CLIPBOARD_IPC.copyOnly, id),
  clipboardCopyAndPaste: (id: string): Promise<boolean> => ipcRenderer.invoke(CLIPBOARD_IPC.copyAndPaste, id),
  clipboardSendToPhone: (id: string): Promise<Result> => ipcRenderer.invoke(CLIPBOARD_IPC.sendToPhone, id),
  clipboardSendCurrentToPhone: (): Promise<Result> => ipcRenderer.invoke(CLIPBOARD_IPC.sendCurrentToPhone),
  clipboardToggleFavorite: (id: string): Promise<ClipboardHistoryItem | null> =>
    ipcRenderer.invoke(CLIPBOARD_IPC.toggleFavorite, id),
  clipboardTogglePinned: (id: string): Promise<ClipboardHistoryItem | null> =>
    ipcRenderer.invoke(CLIPBOARD_IPC.togglePinned, id),
  clipboardDeleteIds: (ids: string[]): Promise<number> => ipcRenderer.invoke(CLIPBOARD_IPC.deleteIds, ids),
  clipboardClearHistory: (keepFavorites?: boolean): Promise<number> =>
    ipcRenderer.invoke(CLIPBOARD_IPC.clearHistory, keepFavorites),
  clipboardCleanCache: (includeNonFavImages?: boolean): Promise<{ removedFiles: number; freedBytes: number }> =>
    ipcRenderer.invoke(CLIPBOARD_IPC.cleanCache, includeNonFavImages),
  clipboardSaveImageAs: (id: string): Promise<Result> => ipcRenderer.invoke(CLIPBOARD_IPC.saveImageAs, id),
  clipboardReadImage: (id: string): Promise<string | null> => ipcRenderer.invoke(CLIPBOARD_IPC.readImage, id),
  clipboardGetConfig: (): Promise<UniversalClipboardConfig> => ipcRenderer.invoke(CLIPBOARD_IPC.getConfig),
  clipboardSaveConfig: (patch: Partial<UniversalClipboardConfig>): Promise<UniversalClipboardConfig> =>
    ipcRenderer.invoke(CLIPBOARD_IPC.saveConfig, patch),
  clipboardPauseSync: (durationMs: number | 'forever'): Promise<UniversalClipboardConfig> =>
    ipcRenderer.invoke(CLIPBOARD_IPC.pauseSync, durationMs),
  clipboardResumeSync: (): Promise<UniversalClipboardConfig> => ipcRenderer.invoke(CLIPBOARD_IPC.resumeSync),
  clipboardClosePanel: () => ipcRenderer.send(CLIPBOARD_IPC.closePanel),
  // v0.5.0 学科语音输入与词典增强
  speechGetConfig: (): Promise<SubjectSpeechConfig> => ipcRenderer.invoke(SPEECH_IPC.getConfig),
  speechSaveConfig: (patch: Partial<SubjectSpeechConfig>): Promise<SubjectSpeechConfig> =>
    ipcRenderer.invoke(SPEECH_IPC.saveConfig, patch),
  onSpeechConfigChanged: (cb: (cfg: SubjectSpeechConfig) => void) => on(SPEECH_IPC.configChanged, cb),
  speechGetLastResult: (): Promise<SpeechResultSnapshot | null> => ipcRenderer.invoke(SPEECH_IPC.getLastResult),
  onSpeechResultChanged: (cb: (snap: SpeechResultSnapshot | null) => void) => on(SPEECH_IPC.resultChanged, cb),
  setDraftMode: (enabled: boolean) => ipcRenderer.send(SPEECH_IPC.draftMode, enabled),
  onDraftPart: (cb: (text: string) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, text: string) => cb(text)
    ipcRenderer.on(SPEECH_IPC.draftPart, listener)
    return () => { ipcRenderer.removeListener(SPEECH_IPC.draftPart, listener) }
  },
  composeDraft: (text: string): Promise<string> => ipcRenderer.invoke(SPEECH_IPC.draftCompose, text),
  speechRetransform: (params: {
    rawText: string
    subject?: SubjectMode
    format?: FormulaOutputFormat
    useAi?: boolean
  }): Promise<SpeechResultSnapshot> => ipcRenderer.invoke(SPEECH_IPC.retransform, params),
  speechConfirmPaste: (text: string): Promise<Result> => ipcRenderer.invoke(SPEECH_IPC.confirmPaste, text),
  speechRememberCorrection: (rule: Omit<SubjectDictRule, 'id'>): Promise<SubjectSpeechConfig> =>
    ipcRenderer.invoke(SPEECH_IPC.rememberCorrection, rule),
  speechSyncDictToPhone: (): Promise<Result> => ipcRenderer.invoke(SPEECH_IPC.syncDictToPhone),
  speechListHotwordCapabilities: (): Promise<ModelHotwordCapability[]> =>
    ipcRenderer.invoke(SPEECH_IPC.listHotwordCapabilities),
  speechExportDictJson: (): Promise<Result> => ipcRenderer.invoke(SPEECH_IPC.exportDictJson),
  speechImportDictJson: (): Promise<Result> => ipcRenderer.invoke(SPEECH_IPC.importDictJson),
  // v0.6.0 拍题 / 截图 OCR + 数理化 LaTeX 公式识别直传
  ocrRecognize: (req: OcrStemRequest): Promise<OcrStemResult> => ipcRenderer.invoke(OCR_IPC.recognize, req),
  ocrPickAndRecognize: (opts?: {
    subject?: SubjectMode
    format?: FormulaOutputFormat
    delivery?: 'paste' | 'clipboard' | 'preview_only'
  }): Promise<OcrStemResult | null> => ipcRenderer.invoke(OCR_IPC.pickAndRecognize, opts),
  ocrGetLastResult: (): Promise<OcrStemResult | null> => ipcRenderer.invoke(OCR_IPC.getLastResult),
  onOcrResultChanged: (cb: (res: OcrStemResult | null) => void) => on(OCR_IPC.resultChanged, cb)
}

export type ReaApi = typeof api

contextBridge.exposeInMainWorld('rea', api)
