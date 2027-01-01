import type {
  AppInfo,
  CaptureResult,
  DictSource,
  DictWord,
  HistoryItem,
  HistoryTab,
  HomeStats,
  HubChange,
  HubRoute,
  MacPermission,
  MacPermissions,
  ShortcutTarget,
  UpdateState
} from '../shared/hub'
import type {
  AnswerPayload,
  AsrUsageStats,
  BailianAsrModel,
  BailianModelMeta,
  BarActionName,
  RefineProvider,
  TryRefineResult,
  BarAlert,
  BarView,
  PcmSource,
  PublicSettings,
  RecordingRequest,
  SettingsInput,
  TestResult,
  VoiceStats
} from '../shared/types'
import type { ShortcutConfigV2, ShortcutDiagnostics } from '../shared/keys'

import type {
  ActivePairingSession,
  LanStatus,
  OcrStemRequest,
  OcrStemResult,
  TransferItem,
  TransferState,
  UsbBridgeStatus,
  VirtualAudioDeviceInfo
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
import type { LiveText } from '../shared/live-text'

type Result = { ok: boolean; message: string }

declare global {
  interface Window {
    rea: {
      // floating bar
      onStartRecording(cb: (req: RecordingRequest) => void): void
      onStopRecording(cb: (playCue: boolean) => void): void
      onPlayStopCue(cb: () => void): void
      onCancelRecording(cb: () => void): void
      onResendCancelled(cb: () => void): void
      onView(cb: (view: BarView) => void): void
      onAlert(cb: (alert: BarAlert) => void): void
      onClearAlert(cb: (id: string | null) => void): void
      onShowIdleBar(cb: (show: boolean) => void): void
      sendLivePcm(seq: number, pcm: Float32Array): void
      onLiveText(cb: (text: LiveText) => void): void
      sendRecording(audio: ArrayBuffer, mimeType: string, voice: VoiceStats, pcm: Float32Array | null, pcmSource?: PcmSource): void
      sendRecordingFailed(message: string): void
      sendAction(action: BarActionName): void
      setInteractive(interactive: boolean): void
      setHitRects(rects: number[][]): void
      onDecodeAudio(cb: (reqId: string, audio: ArrayBuffer) => void): void
      sendDecoded(reqId: string, pcm: Float32Array | null): void
      translateTo(code: string): void
      resolveDroppedFilePaths(files: File[]): string[]
      // answer card
      onCardShow(cb: (payload: AnswerPayload) => void): void
      cardPayload(): Promise<AnswerPayload | null>
      closeCard(): void
      resizeCard(height: number): void
      copyText(text: string): Promise<void>
      // settings
      getSettings(): Promise<PublicSettings>
      saveSettings(input: SettingsInput): Promise<void>
      testConnection(apiKey?: string): Promise<TestResult>
      testCustom(baseUrl: string, apiKey?: string, serviceId?: string): Promise<TestResult>
      testBailian(apiKey?: string, model?: BailianAsrModel): Promise<TestResult>
      testBailianRecognize(pcm: Float32Array, apiKey?: string, model?: BailianAsrModel): Promise<TestResult>
      listBailianModels(): Promise<BailianModelMeta[]>
      getAsrUsageStats(): Promise<AsrUsageStats>
      resetAsrUsageStats(): Promise<AsrUsageStats>
      testSiliconflow(apiKey?: string): Promise<TestResult>
      tryRefine(provider: RefineProvider, serviceId?: string): Promise<TryRefineResult>
      openExternal(url: string): Promise<void>
      // hub
      onHubChanged(cb: (change: HubChange) => void): void
      onNavigate(cb: (route: HubRoute) => void): void
      stats(): Promise<HomeStats>
      historyList(tab: HistoryTab, offset: number, limit: number): Promise<HistoryItem[]>
      historyDelete(id: string): Promise<void>
      historyDeleteAll(): Promise<void>
      historyRetry(id: string): Promise<string | null>
      historySaveAudio(id: string): Promise<Result>
      historyAnswer(id: string): Promise<void>
      dictList(query: string, source: DictSource | null): Promise<DictWord[]>
      dictAdd(term: string, heardAs: string[]): Promise<Result>
      dictUpdate(id: number, term: string, heardAs: string[]): Promise<Result>
      dictDelete(ids: number[]): Promise<number>
      dictImport(): Promise<Result>
      appInfo(): Promise<AppInfo>
      openDataDir(): Promise<void>
      chooseDataDir(): Promise<Result & { canceled?: boolean; dataDir?: string }>
      resetDataDir(): Promise<Result & { dataDir?: string }>
      copyDiagnostics(): Promise<void>
      captureShortcut(target: ShortcutTarget): Promise<CaptureResult>
      captureShortcutEntry(entryId?: string): Promise<CaptureResult>
      cancelCapture(): Promise<void>
      getShortcutConfigV2(): Promise<ShortcutConfigV2>
      saveShortcutConfigV2(cfg: ShortcutConfigV2): Promise<ShortcutConfigV2>
      applyShortcutPreset(preset: 'recommended_mouse_alt' | 'default_keyboard'): Promise<ShortcutConfigV2>
      getShortcutDiagnostics(): Promise<ShortcutDiagnostics>
      reinitInputHooks(): Promise<Result>
      setMouseTestMode(enabled: boolean): void
      onMouseTestEvent(cb: (ev: { vk: number; name: string; down: boolean; at: number }) => void): void
      permissions(): Promise<MacPermissions | null>
      grantPermission(kind: MacPermission): Promise<void>
      relaunch(): Promise<void>
      updateState(): Promise<UpdateState>
      updateCheck(): Promise<void>
      updateInstall(): Promise<void>
      windowsListening: boolean
      listening(action: 'study' | 'daily'): void
      dimTitleBar(dim: boolean): void
      onUpdateChanged(cb: (s: UpdateState) => void): void
      // LAN 手机互联
      lanGetStatus(): Promise<LanStatus>
      onLanStatus(cb: (s: LanStatus) => void): void
      lanSetEnabled(enabled: boolean): Promise<LanStatus>
      lanSetBindAddress(ip: string): Promise<LanStatus>
      lanRefreshInterfaces(): Promise<LanStatus>
      lanCreatePairing(): Promise<ActivePairingSession>
      lanCancelPairing(): Promise<void>
      lanRevokeDevice(deviceId: string): Promise<boolean>
      lanSetPrimaryDevice(deviceId: string): Promise<LanStatus>
      lanUsbRefresh(): Promise<UsbBridgeStatus | null>
      lanUsbEnableReverse(serial?: string): Promise<UsbBridgeStatus | null>
      lanUsbDisableReverse(): Promise<UsbBridgeStatus | null>
      onLanAudioLevel(cb: (level: number) => void): void
      // 电脑通用麦克风（虚拟音频端点输出）
      vmicSetSink(deviceId: string, label: string): Promise<LanStatus>
      vmicSetMuted(muted: boolean): Promise<LanStatus>
      vmicOpenSoundSettings(): Promise<void>
      onVmicStart(cb: (payload: { sinkDeviceId: string; muted: boolean; sampleRate?: number }) => void): void
      onVmicPcm(cb: (pcm: Float32Array) => void): void
      onVmicStop(cb: () => void): void
      onVmicMuted(cb: (muted: boolean) => void): void
      sendVmicStats(stats: { bufferMs: number; underruns: number; overruns: number; error?: string }): void
      sendVmicDevices(devices: VirtualAudioDeviceInfo[]): void
      // 剪贴板与文件双向互传
      transferGetState(): Promise<TransferState | null>
      onTransferState(cb: (s: TransferState) => void): void
      transferSetClipboardSync(enabled: boolean): Promise<TransferState | null>
      transferSendText(text: string): Promise<TransferItem>
      transferSendFiles(filePaths: string[]): Promise<TransferItem[]>
      transferDropSendFiles(filePaths: string[]): Promise<{ ok: boolean; count: number; message: string }>
      transferPickAndSendFiles(): Promise<TransferItem[]>
      transferRetryItem(id: string): Promise<TransferItem>
      transferDeleteItem(id: string): Promise<boolean>
      transferClearItems(): Promise<void>
      transferCopyItemText(text: string): Promise<void>
      transferOpenFile(id: string): Promise<Result>
      transferRevealFile(id: string): Promise<Result>
      transferOpenReceiveDir(): Promise<void>
      transferChooseReceiveDir(): Promise<{ ok: boolean; canceled?: boolean; message?: string; state?: TransferState }>
      transferResetReceiveDir(): Promise<TransferState | null>
      transferReadImagePreview(id: string): Promise<string | null>
      // v0.5.0 万能剪贴板
      clipboardList(query?: ClipboardQuery): Promise<ClipboardHistoryItem[]>
      clipboardStats(): Promise<ClipboardCacheStats | null>
      onClipboardChanged(cb: () => void): void
      onClipboardOpenPanel(cb: () => void): void
      clipboardCopyOnly(id: string): Promise<boolean>
      clipboardCopyAndPaste(id: string): Promise<boolean>
      clipboardSendToPhone(id: string): Promise<Result>
      clipboardSendCurrentToPhone(): Promise<Result>
      clipboardToggleFavorite(id: string): Promise<ClipboardHistoryItem | null>
      clipboardTogglePinned(id: string): Promise<ClipboardHistoryItem | null>
      clipboardDeleteIds(ids: string[]): Promise<number>
      clipboardClearHistory(keepFavorites?: boolean): Promise<number>
      clipboardCleanCache(includeNonFavImages?: boolean): Promise<{ removedFiles: number; freedBytes: number }>
      clipboardSaveImageAs(id: string): Promise<Result>
      clipboardReadImage(id: string): Promise<string | null>
      clipboardGetConfig(): Promise<UniversalClipboardConfig>
      clipboardSaveConfig(patch: Partial<UniversalClipboardConfig>): Promise<UniversalClipboardConfig>
      clipboardPauseSync(durationMs: number | 'forever'): Promise<UniversalClipboardConfig>
      clipboardResumeSync(): Promise<UniversalClipboardConfig>
      clipboardClosePanel(): void
      // v0.5.0 学科语音输入与词典增强
      speechGetConfig(): Promise<SubjectSpeechConfig>
      speechSaveConfig(patch: Partial<SubjectSpeechConfig>): Promise<SubjectSpeechConfig>
      onSpeechConfigChanged(cb: (cfg: SubjectSpeechConfig) => void): void
      speechGetLastResult(): Promise<SpeechResultSnapshot | null>
      onSpeechResultChanged(cb: (snap: SpeechResultSnapshot | null) => void): void
      setDraftMode(enabled: boolean): void
      onDraftPart(cb: (text: string) => void): () => void
      composeDraft(text: string): Promise<string>
      watchMicStatus(cb: (status: LanStatus) => void): () => void
      speechRetransform(params: {
        rawText: string
        subject?: SubjectMode
        format?: FormulaOutputFormat
        useAi?: boolean
      }): Promise<SpeechResultSnapshot>
      speechConfirmPaste(text: string): Promise<Result>
      speechRememberCorrection(rule: Omit<SubjectDictRule, 'id'>): Promise<SubjectSpeechConfig>
      speechSyncDictToPhone(): Promise<Result>
      speechListHotwordCapabilities(): Promise<ModelHotwordCapability[]>
      speechExportDictJson(): Promise<Result>
      speechImportDictJson(): Promise<Result>
      // v0.6.0 拍题 / 截图 OCR + 数理化 LaTeX 公式识别直传
      ocrRecognize(req: OcrStemRequest): Promise<OcrStemResult>
      ocrPickAndRecognize(opts?: {
        subject?: SubjectMode
        format?: FormulaOutputFormat
        delivery?: 'paste' | 'clipboard' | 'preview_only'
      }): Promise<OcrStemResult | null>
      ocrGetLastResult(): Promise<OcrStemResult | null>
      onOcrResultChanged(cb: (res: OcrStemResult | null) => void): void
    }
  }
}

export {}
