import {
  app,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  net,
  safeStorage,
  screen,
  session,
  shell,
  systemPreferences,
  Tray,
  BrowserWindow
} from 'electron'
import { importVideo } from './import-video'
import { loadSenseVoice } from './asr/sensevoice'
import { randomUUID } from 'node:crypto'
import { dailyState, isMode, syncDailyCaptions } from '../shared/captions'
import { cpSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { appendFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { HUB, type AskResult, type MacPermission, type UpdateState } from '../shared/hub'
import {
  buildDefaultEntriesFromLegacy,
  buildRecommendedMouseAltPreset,
  DEFAULT_BINDINGS,
  isMouseKey,
  keyName,
  shortcutLabel,
  VK,
  type DictationMode,
  type RecordingLifecycleState,
  type ShortcutAction,
  type ShortcutConfigV2,
  type ShortcutDiagnostics,
  type ShortcutEntry
} from '../shared/keys'
import { findLanguage } from '../shared/languages'
import {
  IPC,
  TRY_REFINE_SAMPLE,
  type AsrEngine,
  type BailianAsrModel,
  type BarActionName,
  type BarAlert,
  type BarInputSource,
  type BarView,
  type AnswerPayload,
  type FocusContext,
  type PcmSource,
  type RefineProvider,
  type Scene,
  type TryRefineResult,
  type VoiceStats
} from '../shared/types'
import {
  CLIPBOARD_IPC,
  LAN_IPC,
  OCR_IPC,
  PHONE_MIC_ID,
  SPEECH_IPC,
  TRANSFER_IPC,
  type OcrStemRequest,
  type OcrStemResult,
  type RefineMode,
  type TransferItem,
  type VirtualAudioDeviceInfo,
  type VirtualMicState
} from '../shared/lan-types'
import { MODEL_HOTWORD_CAPABILITIES, selectDynamicHotwords } from '../shared/hotwords'
import { cleanOralFillers } from '../shared/speech-engine'
import type { FormulaOutputFormat, SubjectDictRule, SubjectMode, VoiceCommandAction } from '../shared/speech-engine'
import type { SpeechResultSnapshot, SubjectSpeechConfig, UniversalClipboardConfig } from '../shared/v050-types'
import { verifyTargetFocus } from './focus-guard'
import { buildImageThumbnailDataUrl } from './lan/clipboard-watcher'
import { LanBridgeServer } from './lan/server'
import { isImageMimeOrName } from './lan/transfer-store'
import { encodeWav16kMono, resampleFloat32To16k, type AudioResultPayload, type TextAckPayload } from './lan/protocol'
import { buildVisionTargets, recognizeStemImage } from './ocr-stem'
import type { FinishedPhoneAudio } from './lan/phone-source'
import { createUniversalClipboardController, type UniversalClipboardController } from './universal-clipboard'
import { runSubjectSpeechPipeline } from './speech-pipeline'
import { isMeaningfulTranscript } from './asr/vad-filter'
import { localAsrFailed, preloadLocalAsr, transcribeLocal } from './asr'
import {
  BAILIAN_MODEL_CATALOG,
  bailianCompatEndpoint,
  checkBailianKey,
  createBailianStream,
  getAsrUsageStats,
  getCachedBailianVocabularyId,
  hydrateAsrUsageStats,
  hydrateBailianVocabularyCache,
  isQwenRealtimeModel,
  recordAsrUsage,
  resetAsrUsageStats,
  syncBailianVocabulary,
  testBailianRecognition,
  transcribeBailianPcm,
  type BailianStream
} from './asr/bailian'
import { createRemoteRecordingFsm } from './remote-recording-fsm'
import { getKeyboardHookStatus, reinstallKeyboardHook } from './platform/win-keyboard'
import { getMouseHookStatus, reinstallMouseHook } from './platform/win-mouse'
import { joinPieces } from './asr/chunk'
import { createLivePreview, type LivePreview } from './asr/live'
import { displayText } from '../shared/live-text'
import { createLiveTidy, resetLiveTidyCooldown, type LiveTidy } from './live-tidy'
import { finishTracking, initAutoLearn, learnFrom, noteKey, trackPaste, type Learned } from './auto-learn'
import { getFocusContext } from './context'
import { checkKey, LONG_TEXT_CHARS, transcribe } from './groq'
import { createDictationKeyMachine, type DictationKeyHandlers } from './hotkey'
import { diagnostics, notifyHub, registerHubIpc } from './hub'
import { checkForUpdates, getUpdateState, installUpdate, notifyUpdaterActivityIdle, startUpdater } from './updater'
import { bundledNotes } from './bundled-notes'
import { perfLine, type PerfValue } from './diagnostics'
import { runHubShots } from './hub-shots'
import { ApiError, apiRequest, chatWithFallback, listModels, setFetch } from './llm'
import { copySelection, isClipboardBusy, pasteText, preparePaste, waitForClipboard } from './paste'
import { pasteLanded, PASTE_CHECK_CHARS } from './paste-check'
import { fixEnglishCase } from './english-case'
import { isStockPhrase } from './hallucination'
import {
  askUserMessage,
  buildAskSelectionPrompt,
  buildRefineSystemPrompt,
  buildTranslatePrompt,
  buildWhisperPrompt,
  needsRefine,
  parseAskReply
} from './prompts'
import { customEndpoint, refineTarget, refineTargets, setupProblem, warmUpConnections } from './providers'
import {
  getApiKey,
  getAppearance,
  getAsrEngine,
  getAsrUsageStatsSaved,
  getBailianFallbackModel,
  getBailianKey,
  getBailianModel,
  getBailianVocab,
  getCloudRefineEnabled,
  getClipboardSyncEnabled,
  getCustomServices,
  getHistoryRetention,
  getInteractionSounds,
  getLanBindAddress,
  getLanEnabled,
  getMicrophoneId,
  getMutedByApp,
  getMuteWhileDictating,
  getPublicSettings,
  getSaveRecordings,
  getShortcutConfigV2,
  getShortcuts,
  getShowIdleBar,
  getPasteMissedAlert,
  getLivePreview,
  getSubjectSpeechConfig,
  getTransferReceiveDir,
  getUniversalClipboardConfig,
  getVmicMuted,
  getVmicSinkDeviceId,
  getVmicSinkLabel,
  getWhisperReference,
  getSiliconflowKey,
  getAutoUpdate,
  getLastRunVersion,
  saveAsrUsageStats,
  saveShortcutConfigV2,
  saveSubjectSpeechConfig,
  saveUniversalClipboardConfig,
  setBailianVocab,
  setClipboardSyncEnabled,
  setLanBindAddress,
  setLanEnabled,
  setLastRunVersion,
  setTransferReceiveDir,
  setVmicMuted,
  setVmicSink,
  getRefineNotes,
  getTranslateTarget,
  isHiddenLaunch,
  saveSettings,
  setMutedByApp,
  setTranslationActive
} from './settings'
import { createShortcutCapture } from './shortcut-capture'
import { applyReplacements } from './replace'
import { checkSiliconflowKey, transcribeSiliconFlow } from './siliconflow'
import { isFillerOnly, tidyRefined } from './text-tidy'
import { dictionaryText, getDb, openStore, pruneHistory, saveBenchRecording, saveRecording } from './store'
import {
  closeAnswerCard,
  createFloatingBar,
  getCard,
  dimHubTitleBar,
  getHub,
  isCardVisible,
  openHub,
  placeBar,
  raiseBar,
  registerCardIpc,
  resizeCard,
  barTakesClicks,
  setBarHitRects,
  setBarInteractive,
  showAnswerCard
} from './windows'
import { isMac, platform } from './platform'
import { grantMacPermission, macPermissions } from './platform/mac'
import { probeRunLoop } from './platform/mac-keyboard'
import { call as helperCall, focusInfo, isMuted, setMuted, startHelper, type FocusInfo } from './platform/helper'

// 独立版本数据目录隔离：绝不读取或覆盖用户原有的 Saydra 0.2.20 (%APPDATA%\Saydra 或 REATypeless)。
// 若在打包目录同级放置 portable.flag，则进入 D 盘绿色便携模式，数据统一存放在程序同级 data 目录。
// 非便携模式支持通过默认数据目录下的 data-dir.json 指针自定义到本地任意盘符/文件夹（如 D 盘）。
const PORTABLE_FLAG = join(dirname(process.execPath), 'portable.flag')
const IS_PORTABLE_MODE = app.isPackaged && existsSync(PORTABLE_FLAG)
const DEFAULT_USER_DATA_DIR = IS_PORTABLE_MODE
  ? join(dirname(process.execPath), 'data')
  : join(app.getPath('appData'), 'SaydraLink')
const DATA_DIR_POINTER_FILE = join(app.getPath('appData'), 'SaydraLink', 'data-dir.json')
let IS_CUSTOM_DATA_DIR = false

function readCustomDataDirPointer(): string | null {
  if (IS_PORTABLE_MODE) return null
  try {
    if (!existsSync(DATA_DIR_POINTER_FILE)) return null
    const raw = JSON.parse(readFileSync(DATA_DIR_POINTER_FILE, 'utf8')) as { dataDir?: string }
    const target = raw?.dataDir?.trim()
    if (!target) return null
    const abs = resolve(target)
    mkdirSync(abs, { recursive: true })
    return abs
  } catch {
    return null
  }
}

const CUSTOM_USER_DATA_DIR = readCustomDataDirPointer()
if (CUSTOM_USER_DATA_DIR && CUSTOM_USER_DATA_DIR.toLowerCase() !== resolve(DEFAULT_USER_DATA_DIR).toLowerCase()) {
  app.setPath('userData', CUSTOM_USER_DATA_DIR)
  IS_CUSTOM_DATA_DIR = true
} else {
  app.setPath('userData', DEFAULT_USER_DATA_DIR)
}

function isNestedPath(a: string, b: string): boolean {
  const ra = resolve(a).toLowerCase().replace(/[\\\/]+$/, '')
  const rb = resolve(b).toLowerCase().replace(/[\\\/]+$/, '')
  return ra === rb || ra.startsWith(`${rb}\\`) || ra.startsWith(`${rb}/`) || rb.startsWith(`${ra}\\`) || rb.startsWith(`${ra}/`)
}

function verifyDirWritable(dir: string): void {
  mkdirSync(dir, { recursive: true })
  const probe = join(dir, `.saydra-link-write-probe-${Date.now()}.tmp`)
  writeFileSync(probe, 'ok', 'utf8')
  unlinkSync(probe)
}

/** 将现有用户关键数据安全复制到新目录（绝不删除旧目录，保留原位备份）。 */
function migrateUserDataSafe(fromDir: string, toDir: string): void {
  mkdirSync(toDir, { recursive: true })
  const entries = [
    'config.json',
    'saydra.db',
    'saydra.db-wal',
    'saydra.db-shm',
    'clipboard.db',
    'clipboard.db-wal',
    'clipboard.db-shm',
    'lan-devices.json',
    'lan-cert.pem',
    'lan-key.pem',
    'lan-transfers.json',
    'clipboard-images',
    'transfers',
    'recordings'
  ]
  for (const name of entries) {
    const src = join(fromDir, name)
    const dst = join(toDir, name)
    if (!existsSync(src)) continue
    try {
      cpSync(src, dst, { recursive: true, force: true })
    } catch {
      /* 锁定的临时文件或不存在时跳过，不中断迁移 */
    }
  }
}

// Self-test: REA_SELFTEST_WAV=<file.wav> runs one full dictation with the wav as
// a fake microphone, prints the result instead of pasting, then exits.
// REA_ASR=local|groq and REA_REFINE=groq|custom force the services under test.
// REA_SELFTEST_ASR_ONLY=1 runs without any refine service (CI has no key): the raw transcript comes out.
const SELFTEST_WAV = process.env.REA_SELFTEST_WAV
const SELFTEST_ASR_ONLY = Boolean(SELFTEST_WAV && process.env.REA_SELFTEST_ASR_ONLY)
if (SELFTEST_WAV) {
  app.commandLine.appendSwitch('use-fake-device-for-media-stream')
  app.commandLine.appendSwitch('use-fake-ui-for-media-stream')
  app.commandLine.appendSwitch('use-file-for-fake-audio-capture', SELFTEST_WAV)
  // macOS sandboxes the audio service, which then cannot open the wav. Self-test only.
  app.commandLine.appendSwitch('disable-features', 'AudioServiceSandbox')
  // Own profile: no clash with an installed instance or the user's settings.
  app.setPath('userData', join(tmpdir(), 'saydra-selftest'))
}

// REA_SELFTEST_LEARN=1: run auto-learn on a sample correction, print what it learned, exit.
// REA_SELFTEST_LEARN=track: the same through a real input box (Windows, from source), see runTrackTest.
const LEARN_TEST = process.env.REA_SELFTEST_LEARN
if (LEARN_TEST) app.setPath('userData', join(tmpdir(), `saydra-learntest-${Date.now()}`))

// REA_HUB_SHOTS=<dir>: screenshot every hub page on sample data (see hub-shots.ts).
const HUB_SHOTS = process.env.REA_HUB_SHOTS
if (HUB_SHOTS) app.setPath('userData', join(tmpdir(), `saydra-hubshots-${Date.now()}`))

// REA_UPDATE_URL=<url>: update from a local folder instead of GitHub (see updater.ts), on a
// throwaway profile. With REA_UPDATE_SHOTS=<dir> it screenshots the hub's 关于 page and the
// bar once the update is downloaded, then exits without installing.
const UPDATE_TEST = process.env.REA_UPDATE_URL
const UPDATE_SHOTS = process.env.REA_UPDATE_SHOTS
// REA_UPDATE_PROFILE=<dir> keeps the profile across runs (the 已更新 notice after a restart).
if (UPDATE_TEST) app.setPath('userData', process.env.REA_UPDATE_PROFILE || join(tmpdir(), `saydra-updatetest-${Date.now()}`))

// REA_ALERT_SHOTS=<dir>: show each kind of alert card on the bar, screenshot, exit.
const ALERT_SHOTS = process.env.REA_ALERT_SHOTS
if (ALERT_SHOTS) app.setPath('userData', join(tmpdir(), `saydra-alertshots-${Date.now()}`))

if (!app.requestSingleInstanceLock()) app.quit()

// Below this much detected voice the clip is silence; sending it would only
// invite Whisper to hallucinate (e.g. 「请不吝点赞…明镜与点点栏目」).
const MIN_VOICED_MS = 250
// Cancelling a recording shorter than this was a slip or someone else's
// Alt shortcut; longer ones get an 「撤销」 card.
const UNDO_CANCEL_AFTER_MS = 1500
const PRUNE_EVERY_MS = 3600_000
const MUTE_AFTER_MS = 500 // after the start cue has played
const STOP_CUE_WAIT_MS = 150 // the stop cue waits this long at most for the sound to come back
const INPUT_CONTEXT_CHARS = 500

const modelsRoot = () =>
  app.isPackaged ? join(process.resourcesPath, 'models') : join(app.getAppPath(), 'data/models')

let bar: BrowserWindow
let tray: Tray
let busy = false
let currentJob: Job | null = null // the dictation being processed
let cancelBeforeJob = false // Esc after stopping, before the audio reached us
let cancelledJob: Job | null = null // for 撤销 on 「转录已取消」 after processing was cancelled
let ctx: FocusContext | null = null
let mode: DictationMode = 'dictate'
let recordStartedAt = 0
let stoppedAt = 0 // the user stopped talking; 0 once the audio has been taken (perf.log)
let handsFree = false
let view: BarView = { kind: 'idle' }
// 问任何问题: the text selected when the mode began, read while the user talks.
let selection: Promise<string | null> | null = null
// Text before the caret in the input box, as context for refine and translate.
let inputBefore: Promise<string | null> | null = null
let recordingSeq = 0
// Text above the pill while the user talks (asr/live.ts). Stopping it hands the
// model back to the final pass, which waits for `liveStopped`.
let live: LivePreview | null = null
let liveTidy: LiveTidy | null = null // 流式输出: punctuation and fillers for settled sentences
let lastLive: LiveStats | null = null // for the job's perf.log line
let liveStopped: Promise<void> = Promise.resolve()
let bailianStream: BailianStream | null = null // real-time DashScope WebSocket while talking
let mutedByUs = false
let lastLearned: Learned = { words: [], heard: [] }
let lanServer: LanBridgeServer | null = null
let universalClipboard: UniversalClipboardController | null = null
let lastSpeechSnapshot: SpeechResultSnapshot | null = null
let lastOcrResult: OcrStemResult | null = null
let lastPastedTextForUndo = ''
let draftWindow: Electron.WebContents | null = null
function collectingDraft(): boolean {
  const hub = getHub()
  if (!hub?.isFocused() || !draftWindow || draftWindow !== hub.webContents || draftWindow.isDestroyed()) return false
  return true
}

function deliverDraftPart(raw: string): boolean {
  if (collectingDraft() && draftWindow) {
    draftWindow.send(SPEECH_IPC.draftPart, raw)
    return true
  }
  manualCopyAlert(raw, '已暂停收集', '对话页不在前台，本段未输入其他应用，请手动复制。')
  return false
}

// 通用麦与听写并行分流（Tee）状态：仅在用户主动按下听写快捷键期间短暂挂载，松开即摘除，绝不中断通用麦音频流
interface ParallelSystemMicTap {
  remoteToken?: string
  sessionId: string
  mode: DictationMode
  startedAt: number
  firstCaptionMs: number | null
  chunks: Float32Array[]
  totalSamples: number
  voicedMs: number
  peakRms: number
  targetFocus: Awaited<ReturnType<typeof focusInfo>>
  focusReady: Promise<void>
}
let parallelTap: ParallelSystemMicTap | null = null

function publishSpeechSnapshot(snap: SpeechResultSnapshot | null): void {
  lastSpeechSnapshot = snap
  getHub()?.webContents.send(SPEECH_IPC.resultChanged, snap)
}

function publishOcrResult(res: OcrStemResult | null): void {
  lastOcrResult = res
  getHub()?.webContents.send(OCR_IPC.resultChanged, res)
  notifyHub('ocr')
}

function resolveAvailableVisionTargets() {
  return buildVisionTargets({
    bailianKey: getBailianKey(),
    siliconflowKey: getSiliconflowKey(),
    groqKey: getApiKey(),
    customServices: getCustomServices().map((c) => ({
      baseUrl: c.baseUrl,
      apiKey: c.apiKey,
      model: c.model
    }))
  })
}

async function readClipboardImageDataUrl(): Promise<string | null> {
  try {
    const items = await clipboard.read()
    for (const item of items) {
      const imgType = item.types.find((t) => t === 'image/png' || t === 'image/jpeg' || t === 'image/webp' || t.startsWith('image/'))
      if (imgType) {
        const blob = await item.getType(imgType)
        if (blob instanceof Blob) {
          const buf = Buffer.from(await blob.arrayBuffer())
          if (buf.length > 0) {
            return `data:${imgType};base64,${buf.toString('base64')}`
          }
        }
      }
    }
  } catch {}
  return null
}

async function executeStemOcr(req: OcrStemRequest, fromRemotePhone = false): Promise<OcrStemResult> {
  // PR #1 · OCR 必须在识别前锁定目标，云端返回后再核对同一控件。
  const delivery = req.delivery ?? 'clipboard'
  if (delivery === 'paste' && !fromRemotePhone) {
    getHub()?.hide()
    await new Promise((resolve) => setTimeout(resolve, 120))
  }
  const capturedTarget = delivery === 'paste' ? await focusInfo(PASTE_CHECK_CHARS) : null
  let imageDataUrl = req.imageDataUrl ?? ''
  if (!imageDataUrl && req.fromClipboard) {
    const clipImg = await readClipboardImageDataUrl()
    if (!clipImg) {
      const emptyRes: OcrStemResult = {
        ok: false,
        id: randomUUID(),
        text: '',
        subject: req.subject ?? 'auto',
        format: req.format ?? 'markdown',
        deliveryStatus: 'error',
        elapsedMs: 0,
        error: '当前电脑剪贴板中没有截图或图片，请先截图（如 Win+Shift+S）后再试'
      }
      publishOcrResult(emptyRes)
      return emptyRes
    }
    imageDataUrl = clipImg
  } else if (!imageDataUrl && req.imagePath) {
    const img = nativeImage.createFromPath(req.imagePath)
    if (img.isEmpty()) {
      const badFile: OcrStemResult = {
        ok: false,
        id: randomUUID(),
        text: '',
        subject: req.subject ?? 'auto',
        format: req.format ?? 'markdown',
        deliveryStatus: 'error',
        elapsedMs: 0,
        error: '无法读取所选图片文件，请选择有效的 PNG / JPG / WebP 图片'
      }
      publishOcrResult(badFile)
      return badFile
    }
    imageDataUrl = `data:image/png;base64,${img.toPNG().toString('base64')}`
  }

  const speechCfg = getSubjectSpeechConfig()
  const ocrRes = await recognizeStemImage({
    imageDataUrl,
    subject: req.subject ?? speechCfg.subjectMode,
    format: req.format ?? (speechCfg.formulaFormat === 'unicode' ? 'unicode' : 'markdown'),
    customPromptHint: req.customPromptHint,
    userRules: speechCfg.subjectDictRules,
    targets: resolveAvailableVisionTargets()
  })

  if (!ocrRes.ok || !ocrRes.text) {
    publishOcrResult(ocrRes)
    if (fromRemotePhone && ocrRes.error) {
      showAlert({
        id: 'ocr-error',
        title: '拍题识公式未成功',
        description: ocrRes.error,
        autoHideMs: 5000
      })
    }
    return ocrRes
  }

  if (delivery === 'paste') {
    const currentFocus = await focusInfo(PASTE_CHECK_CHARS)
    const guard = verifyTargetFocus('ocr', capturedTarget, currentFocus)
    if (!guard.allowed) {
      universalClipboard?.suppressText(ocrRes.text)
      clipboard.writeText(ocrRes.text)
      ocrRes.deliveryStatus = 'copied'
      manualCopyAlert(ocrRes.text, '拍题公式已提取 · 已复制到剪贴板', guard.detail)
    } else {
      lastPastedTextForUndo = ocrRes.text
      await pasteText(ocrRes.text)
      ocrRes.deliveryStatus = 'pasted'
      showAlert({
        id: 'ocr-done',
        title: fromRemotePhone ? '收到手机拍题公式 · 已输入光标处' : '题干与公式已粘贴',
        autoHideMs: 2800
      })
    }
  } else if (delivery === 'clipboard') {
    universalClipboard?.suppressText(ocrRes.text)
    clipboard.writeText(ocrRes.text)
    ocrRes.deliveryStatus = 'copied'
    if (fromRemotePhone) {
      showAlert({
        id: 'ocr-copied',
        title: '手机拍题公式已复制到电脑剪贴板',
        quote: ocrRes.text.replace(/\s+/g, ' ').slice(0, 80),
        autoHideMs: 4000
      })
    }
  } else {
    ocrRes.deliveryStatus = 'preview'
  }

  publishOcrResult(ocrRes)
  return ocrRes
}

function handleVoiceCommandAction(cmd: VoiceCommandAction): string {
  switch (cmd.type) {
    case 'newline':
      void pasteText('\n')
      return '已执行语音指令：换行'
    case 'new_paragraph':
      void pasteText('\n\n')
      return '已执行语音指令：另起一段'
    case 'insert_comma':
      void pasteText('，')
      return '已执行语音指令：插入逗号'
    case 'insert_quotes':
      void pasteText('“”')
      return '已执行语音指令：插入引号'
    case 'start_list':
      void pasteText('\n1. ')
      return '已执行语音指令：开始列表'
    case 'switch_subject': {
      const next = saveSubjectSpeechConfig({ subjectMode: cmd.subject })
      getHub()?.webContents.send(SPEECH_IPC.configChanged, next)
      return `已切换学科模式：${cmd.subject}`
    }
    case 'switch_raw': {
      const next = saveSubjectSpeechConfig({ processMode: 'raw' })
      getHub()?.webContents.send(SPEECH_IPC.configChanged, next)
      return '已切换为原文输出模式'
    }
    case 'undo_last_edit':
      if (lastPastedTextForUndo) {
        manualCopyAlert(lastPastedTextForUndo, '已记录可恢复内容', '可按 Ctrl+Z 撤销上次输入，或点击下方按钮复制原文。')
      }
      return '已提示撤销上一次输入'
    case 'delete_last_sentence':
      return '请使用 Ctrl+Z 安全撤销上一句（为防误删，不盲目注入多次退格）'
  }
}

function defaultTransferReceiveDir(): string {
  try {
    return join(app.getPath('downloads'), 'SaydraLink')
  } catch {
    return join(app.getPath('userData'), 'transfers', 'received')
  }
}

function buildFilePreviewIfImage(filePath: string): string | undefined {
  if (!isImageMimeOrName('', filePath)) return undefined
  try {
    const img = nativeImage.createFromPath(filePath)
    return buildImageThumbnailDataUrl(img)
  } catch {
    return undefined
  }
}
let activeInputSource: BarInputSource = 'local'
let phoneSessionId: string | null = null
let phoneTargetFocus: FocusInfo | null = null
let phoneFirstCaptionMs: number | null = null
let phoneStartedAt = 0
let activeSystemMicSessionId: string | null = null
let virtualMicState: VirtualMicState = {
  sinkDeviceId: '',
  sinkLabel: '',
  pairedInputLabel: '',
  virtualCableDetected: false,
  streaming: false,
  muted: false,
  bufferMs: 0,
  underruns: 0,
  overruns: 0
}

function broadcastLanStatus(): void {
  if (!lanServer) return
  const s = lanServer.getStatus()
  getHub()?.webContents.send(LAN_IPC.statusChanged, s)
  bar?.webContents.send(LAN_IPC.statusChanged, s)
}

function inferPairedVirtualInputLabel(sinkLabel: string, inputs: VirtualAudioDeviceInfo[]): string {
  const cableInputRe = /CABLE Input/i
  if (cableInputRe.test(sinkLabel)) {
    const exact = inputs.find((d) => /CABLE Output/i.test(d.label))
    return exact?.label || 'CABLE Output (VB-Audio Virtual Cable)'
  }
  const virtualInput = inputs.find((d) => d.isVirtualCable)
  return virtualInput?.label || ''
}

function stopSystemMicOutput(): void {
  if (parallelTap) {
    cancelParallelSystemMicDictation('通用麦已停止，并行听写已中止')
  }
  const wasStreaming = virtualMicState.streaming || activeSystemMicSessionId !== null
  if(studyMic) {
    studyMic=null
    if(studyWindow && !studyWindow.isDestroyed())studyWindow.webContents.send('study:action','disconnect')
  }
  activeSystemMicSessionId = null
  virtualMicState = {
    ...virtualMicState,
    streaming: false,
    bufferMs: 0
  }
  if (wasStreaming) {
    bar?.webContents.send(LAN_IPC.vmicStop)
    broadcastLanStatus()
    notifyUpdaterActivityIdle()
  }
}

function startParallelSystemMicDictation(m: DictationMode): boolean {
  if (busy || phoneSessionId || parallelTap) {
    lastShortcutFailure = '正在处理上一条语音，请稍候'
    return false
  }
  const problem = SELFTEST_ASR_ONLY ? null : setupProblem()
  if (problem) {
    lastShortcutFailure = problem
    showAlert({
      id: 'setup',
      title: '还不能开始',
      description: problem,
      actions: [{ label: '打开设置', action: 'open-settings', primary: true }]
    })
    openHub('welcome')
    return false
  }
  if (m === 'translate' && !getTranslateTarget()) {
    noLanguageAlert()
    return false
  }

  void finishTracking()
  activeInputSource = 'phone-audio'
  localRecordingLifecycle = 'recording'
  mode = m
  handsFree = false
  selection = null
  const startedAt = Date.now()
  recordStartedAt = startedAt
  const seq = ++recordingSeq
  scheduleMute(seq)
  if (m === 'ask') beginAsk(true)

  const tap: ParallelSystemMicTap = {
    sessionId: `parallel-${randomUUID()}`,
    mode: m,
    startedAt,
    firstCaptionMs: null,
    chunks: [],
    totalSamples: 0,
    voicedMs: 0,
    peakRms: 0,
    targetFocus: null,
    focusReady: Promise.resolve()
  }
  tap.focusReady = focusInfo(PASTE_CHECK_CHARS)
    .then((info) => {
      tap.targetFocus = info
      inputBefore = Promise.resolve(info?.before ?? null)
    })
    .catch(() => {
      tap.targetFocus = null
      inputBefore = Promise.resolve(null)
    })
  parallelTap = tap

  ctx = null
  void getFocusContext().then((c) => {
    ctx = c
    if (c?.appName) cachedFrontAppName = c.appName
  })

  loopDelay.reset()
  warmUpConnections()
  bar.webContents.send(IPC.clearAlert, null)
  bar.webContents.send(IPC.liveText, { settled: '', tail: '' })
  placeBar(bar)
  raiseBar(bar)
  setView(recordingView('phone-audio'))

  startAudioStream(
    (settled, tail) => {
      if (tap.firstCaptionMs === null && (settled || tail)) {
        tap.firstCaptionMs = Date.now() - tap.startedAt
      }
    },
    getCloudRefineEnabled()
  )
  return true
}

function cancelParallelSystemMicDictation(notice?: string): void {
  const tap = parallelTap
  parallelTap = null
  if (!tap) return
  localRecordingLifecycle = 'idle'
  cancelledJob = null
  stopLivePreview(false)
  abortBailianStream()
  void restoreAudio()
  activeInputSource = 'local'
  setView({ kind: 'idle' })
  if (keys.phase !== 'idle') {
    queueMicrotask(() => {
      if (keys.phase !== 'idle') keys.click('cancel')
    })
  }
  if (notice) {
    showAlert({ id: 'parallel-cancel', title: notice, autoHideMs: 3000 })
  } else if (Date.now() - tap.startedAt >= UNDO_CANCEL_AFTER_MS) {
    showAlert({
      id: 'cancelled',
      title: '转录已取消',
      autoHideMs: 3000
    })
  }
}

async function stopParallelSystemMicDictation(): Promise<void> {
  const tap = parallelTap
  parallelTap = null
  if (!tap) return
  await tap.focusReady
  const pcm = new Float32Array(tap.totalSamples)
  let off = 0
  for (const chunk of tap.chunks) {
    pcm.set(chunk, off)
    off += chunk.length
  }
  const finished: FinishedPhoneAudio = {
    sessionId: tap.sessionId,
    purpose: 'dictate',
    refine: getCloudRefineEnabled() ? 'ai' : 'raw',
    pcm,
    receivedFrames: tap.chunks.length,
    droppedFrames: 0,
    duplicateFrames: 0,
    startedAt: tap.startedAt,
    recordMs: Date.now() - tap.startedAt,
    voicedMs: tap.voicedMs,
    peakRms: tap.peakRms
  }
  await finishPhoneDictationAudio(finished, tap.targetFocus, tap.firstCaptionMs, tap.mode, false)
}

async function finishPhoneDictationAudio(
  finished: FinishedPhoneAudio,
  capturedFocus: Awaited<ReturnType<typeof focusInfo>>,
  firstCaptionMs: number | null,
  dictMode: DictationMode,
  notifyRemoteFsm: boolean
): Promise<AudioResultPayload> {
  const stopAt = Date.now()
  const sid = finished.sessionId
  const forDraft = dictMode === 'dictate' && collectingDraft()

  busy = true
  if (notifyRemoteFsm) remoteFsm.onRecognizing(sid)
  else localRecordingLifecycle = 'recognizing'
  stopLivePreview(true)
  const jobLive = lastLive
  lastLive = null
  const jobBailian = bailianStream
  bailianStream = null
  void restoreAudio()
  setView(processingView(dictMode, 'phone-audio'))

  try {
    // A live caption is evidence of quiet speech. Still require a final transcript before delivery.
    const quietWithoutCaption = firstCaptionMs === null && finished.voicedMs < MIN_VOICED_MS
    if (quietWithoutCaption || finished.pcm.length < MIN_TAIL_SAMPLES) {
      jobBailian?.abort()
      setView({ kind: 'idle' })
      showAlert({ title: '没有检测到语音', description: '手机麦克风未输入有效语音内容。', autoHideMs: 2500 })
      return { type: 'audio.result', sessionId: sid, status: 'empty', reason: 'no_speech' }
    }

    const engine = getAsrEngine()
    // 仅在用户显式选用云端文件上传型 ASR（Groq / 硅基流动）时在内存中封装 WAV，绝不写盘
    const memAudio =
      engine === 'groq' || engine === 'siliconflow' ? encodeWav16kMono(finished.pcm) : new ArrayBuffer(0)

    const job: Job = {
      id: randomUUID(),
      createdAt: Date.now(),
      audio: memAudio,
      mimeType: 'audio/wav',
      pcm: finished.pcm,
      pcmSource: 'tap',
      ctx,
      mode: dictMode,
      recordMs: finished.recordMs,
      voice: { voicedMs: finished.voicedMs, peakRms: finished.peakRms, micOpenMs: 0 },
      inputBefore,
      stoppedAt: stopAt,
      stopMs: 0,
      live: jobLive,
      bailian: jobBailian,
      skipSaveAudio: true
    }

    const tAsr = performance.now()
    const rec = await recognize(job)
    const transcribeMs = performance.now() - tAsr
    if (!rec.raw) {
      setView({ kind: 'idle' })
      showAlert({ title: '没有检测到语音', description: '请靠近手机麦克风再说一次。', autoHideMs: 2500 })
      return { type: 'audio.result', sessionId: sid, status: 'empty', reason: 'empty_transcript' }
    }
    if (isFillerOnly(rec.raw, job.ctx?.scene ?? 'other')) {
      setView({ kind: 'idle' })
      showAlert({ title: '只听到了语气词', description: '这次没有输入任何内容。', autoHideMs: 2500 })
      return { type: 'audio.result', sessionId: sid, status: 'empty', reason: 'filler_only' }
    }

    if (forDraft) {
      setView({ kind: 'idle' })
      const saved = deliverDraftPart(rec.raw)
      return { type: 'audio.result', sessionId: sid, purpose: 'dictate', status: 'manual_copy',
        reason: saved ? 'draft_collected' : 'focus_changed', text: rec.raw, refined: false }
    }
    const preparedPaste = preparePaste()
    const tRef = performance.now()
    if (notifyRemoteFsm) remoteFsm.onPolishing()
    else localRecordingLifecycle = 'polishing'
    const dictRes = await refineDictation(job, rec, finished.refine, 'phone_mic')
    const out = dictRes.out
    const refineMs = performance.now() - tRef
    const wasRefined = finished.refine === 'ai' && Boolean(out.model) && !out.fallback
    const refineFallback =
      finished.refine === 'ai' && !wasRefined
        ? out.fallback || 'AI 整理未启用或失败，已输出本地转换结果'
        : null

    if (dictRes.command) {
      const cmdMsg = handleVoiceCommandAction(dictRes.command)
      setView({ kind: 'idle' })
      showAlert({ id: 'voice-cmd', title: cmdMsg, autoHideMs: 2500 })
      return {
        type: 'audio.result',
        sessionId: sid,
        purpose: 'dictate',
        status: 'pasted',
        text: cmdMsg,
        refined: false,
        timings: { firstCaptionMs, stopToFinalMs: Date.now() - stopAt }
      }
    }

    if (!out.text.trim()) {
      setView({ kind: 'idle' })
      return { type: 'audio.result', sessionId: sid, status: 'empty', reason: 'no_speech' }
    }

    // 粘贴前严格校验焦点：焦点切换或目标不可编辑时绝不执行 Ctrl+V，改为展示全文与手动复制
    const currentFocus = await focusInfo(PASTE_CHECK_CHARS)
    const guard = verifyTargetFocus('audio', capturedFocus, currentFocus)
    const stopToFinalMs = Date.now() - stopAt

    let status: 'pasted' | 'manual_copy' = 'pasted'
    if (dictRes.snapshot.pendingConfirm) {
      status = 'manual_copy'
      setView({ kind: 'idle' })
      manualCopyAlert(out.text, '已开启「确认后输入」', '请在电脑端主页对比预览并确认粘贴，或点击下方直接复制。')
    } else if (!guard.allowed) {
      status = 'manual_copy'
      setView({ kind: 'idle' })
      const title =
        guard.reason === 'no_captured_target'
          ? '录音开始时未锁定输入框 · 请手动复制'
          : guard.reason === 'unverifiable_target'
            ? '无法确认仍是原输入框 · 请手动复制'
            : guard.reason === 'focus_changed'
              ? '目标输入框已切换 · 请手动复制'
              : '当前焦点不可编辑 · 请手动复制'
      manualCopyAlert(out.text, title, guard.detail)
    } else {
      const seq = recordingSeq
      const checkMissed = getPasteMissedAlert()
      let keySeqAtPaste = userKeySeq
      await pasteText(out.text, {
        prepared: preparedPaste,
        before: checkMissed
          ? () => {
              keySeqAtPaste = userKeySeq
              return Promise.resolve(currentFocus)
            }
          : undefined,
        landed: checkMissed ? (was) => checkPaste(was, out.text, keySeqAtPaste) : undefined,
        onSettled: (landed) => {
          if (seq !== recordingSeq) return
          if (landed === false && getPasteMissedAlert()) pasteMissedAlert(out.text)
          else void trackPaste(out.text)
        }
      })
      setView({ kind: 'done', source: 'phone-audio' })
    }

    if (keepHistory()) {
      try {
        getDb().saveHistory({
          ...baseRow(job, null),
          status: 'ok',
          rawText: rec.raw,
          refinedText: out.text,
          asrEngine: rec.engine,
          model: out.model,
          transcribeMs: Math.round(transcribeMs),
          refineMs: Math.round(refineMs),
          error: null,
          selectedText: null,
          askResult: null
        })
        notifyHub('history')
      } catch (e) {
        console.warn('phone history write failed', e)
      }
    }

    return {
      type: 'audio.result',
      sessionId: sid,
      purpose: 'dictate',
      status,
      text: out.text,
      refined: wasRefined,
      refineFallback,
      reason: guard.allowed ? null : (guard.reason ?? 'not_editable'),
      timings: { firstCaptionMs, stopToFinalMs }
    }
  } catch (err) {
    setView({ kind: 'error' })
    const { title, description } = alertFor(err)
    showAlert({ id: 'dictation-error', title, description, autoHideMs: 5000 })
    return {
      type: 'audio.result',
      sessionId: sid,
      status: 'error',
      reason: err instanceof Error ? err.message : String(err)
    }
  } finally {
    busy = false
    activeInputSource = 'local'
    if (notifyRemoteFsm) remoteFsm.onCompleted()
    else localRecordingLifecycle = 'idle'
  }
}

interface LiveStats {
  reads: LivePreview
  tidy: LiveTidy | null
}

interface Job {
  id: string // history row id; a retry reuses it
  createdAt: number
  audio: ArrayBuffer // webm/opus, for Whisper, retries and saved recordings
  mimeType: string
  pcm: Float32Array | null // 16 kHz mono, for the local engine
  pcmSource?: PcmSource // 'tap' = directly from Worklet (offset-aligned with live stream)
  ctx: FocusContext | null
  mode: DictationMode
  recordMs: number
  voice: VoiceStats
  fromHub?: boolean // retried from 历史记录: no paste, no bar alerts, result goes back to the hub
  selection?: Promise<string | null> | null // 问任何问题 only
  inputBefore?: Promise<string | null> | null
  cancelled?: boolean // Esc while processing: the result is dropped
  stoppedAt?: number // when the user stopped talking; only the first run of a job has it (perf.log)
  stopMs?: number // stopping until the audio reached us
  live?: LiveStats | null // reads and tidied sentences go to perf.log
  bailian?: BailianStream | null // live DashScope WS session to finish on stop
  skipSaveAudio?: boolean // 手机麦克风模式默认绝不落盘保存录音
}

// What a mode produced from the transcript, and how to deliver it.
interface Output {
  text: string // pasted, or the answer shown on the card
  prompt: string // the user's words as shown in history: cleaned up where possible
  model: string
  askResult: AskResult | null
  selectedText: string | null
  fallback?: string // services that failed before one answered, e.g. 「Groq:rate_limit」
}
// Last failed dictation, kept for the retry button on the alert card.
let pending: Job | null = null

const keepHistory = () => getHistoryRetention() !== 'never'

function setView(next: BarView): void {
  view = next
  bar.webContents.send(IPC.setView, next)
  if (next.kind === 'done') announceUpdateSoon()
  if (next.kind === 'idle') notifyUpdaterActivityIdle()
}

function showAlert(alert: Omit<BarAlert, 'id'> & { id?: string }): void {
  if (SELFTEST_WAV && alert.id === 'cancelled') return console.log(`  alert: ${alert.title}`) // REA_SELFTEST_CANCEL
  if (SELFTEST_WAV) {
    console.log(`SELFTEST FAIL: ${alert.title}${alert.description ? `：${alert.description}` : ''}`)
    return app.exit(1)
  }
  bar.webContents.send(IPC.showAlert, { id: alert.id ?? alert.title, ...alert })
}

// Wording for failures, with the next step on a button.
function alertFor(err: unknown): Omit<BarAlert, 'id'> & { retry: boolean } {
  const retry = [{ label: '重试', action: 'retry' as const, primary: true }]
  if (err instanceof ApiError) {
    if (err.kind === 'auth')
      return {
        title: '需要检查设置',
        description: err.message,
        actions: [{ label: '打开设置', action: 'open-settings', primary: true }],
        retry: false
      }
    if (err.kind === 'network' || err.kind === 'timeout')
      return { title: '网络连接不佳', description: '无法完成写作。点击重试继续。', actions: retry, retry: true }
    if (err.kind === 'rate_limit')
      return { title: '当前需求量大', description: `${err.message}。点击重试继续。`, actions: retry, retry: true }
  }
  console.warn('dictation failed', err)
  return { title: '出现问题', description: '无法完成写作。点击重试继续。', actions: retry, retry: true }
}

// Groq Whisper's take on the same audio, for refine to check English words against
// (SenseVoice hears Chinese well and English badly, Whisper the other way round).
// Started alongside recognition rather than after it; never holds dictation up for long.
function whisperReference(job: Job): Promise<string | null> {
  const apiKey = getApiKey()
  if (!apiKey || !getWhisperReference()) return Promise.resolve(null)
  const heard = transcribe(apiKey, job.audio, { mimeType: job.mimeType, prompt: buildWhisperPrompt(dictionaryText()) })
    // Only there to settle English words: none in it, or a stock outro, and it is no use.
    .then((r) => (/[A-Za-z]/.test(r.text) && !isStockPhrase(r.rawText) ? r.text : null))
    .catch((err) => (console.warn('whisper reference failed', err), null))
  const limit = new Promise<null>((r) => setTimeout(() => r(null), Math.min(8000, 3000 + job.recordMs / 10)))
  return Promise.race([heard, limit])
}

// Measured 2026-10-24 on 18 real dictations: Whisper ran at most 0.6 s past local recognition.
const NO_LETTERS_WAIT_MS = 1000

interface Recognized {
  raw: string
  engine: AsrEngine
  heard?: string | null // see whisperReference
  waitedMs?: number // held up waiting for whisperReference after recognition finished
}

// 词典 「常被识别成」: the user's fixed replacements.
const applyHeardAs = (text: string): string => applyReplacements(text, getDb().replacements())

// Minimum remaining audio worth feeding to SenseVoice (~25 ms, one fbank frame).
const MIN_TAIL_SAMPLES = 400

// The local model, loaded on demand when it is the fallback for 硅基流动.
// Reuses sentences already settled while talking when the PCM came from the same
// 16 kHz Worklet stream, so post-stop work only covers the remaining tail.
async function transcribeOnDevice(job: Job): Promise<string> {
  const pcm = job.pcm ?? (await decodeInBar(job.audio))
  if (!pcm) throw new Error('录音解码失败')
  await preloadLocalAsr(modelsRoot())
  await liveStopped
  const prev = job.live?.reads.settledResult()
  if (prev?.valid && prev.settledSamples > 0 && job.pcmSource === 'tap' && prev.settledSamples <= pcm.length) {
    const remaining = pcm.subarray(prev.settledSamples)
    const tail = remaining.length >= MIN_TAIL_SAMPLES ? await transcribeLocal(remaining) : ''
    return joinPieces([...prev.settled, tail])
  }
  return transcribeLocal(pcm)
}

// Bailian real-time streaming ASR, or SenseVoice (local / SiliconFlow) with
// Whisper reference for English; falls back to local SenseVoice, then Groq Whisper.
let sfKeyWarned = false
let bailianKeyWarned = false

function bailianCorpusTermsForCurrentSubject(): string[] {
  const cfg = getSubjectSpeechConfig()
  return selectDynamicHotwords({
    subject: cfg.subjectMode,
    userTerms: getDb().terms(),
    capabilityId: 'bailian:qwen3-asr-flash-realtime'
  })
}

async function recognize(job: Job): Promise<Recognized> {
  const engine = getAsrEngine()
  if (engine === 'bailian' && Boolean(getBailianKey())) {
    const key = getBailianKey()
    const model = getBailianModel()
    const corpusTerms = isQwenRealtimeModel(model) ? bailianCorpusTermsForCurrentSubject() : undefined
    try {
      let said: string
      let metrics: { connectMs: number | null; recognizeMs: number | null; audioMs: number } | null = null
      if (job.bailian) {
        const stream = job.bailian
        job.bailian = null
        said = await stream.finish()
        metrics = stream.getMetrics()
      } else {
        const pcm = job.pcm ?? (await decodeInBar(job.audio))
        if (!pcm) throw new Error('录音解码失败')
        said = await transcribeBailianPcm(key, pcm, {
          model,
          vocabularyId: getCachedBailianVocabularyId(key, model),
          corpusTerms
        })
      }
      if (metrics) {
        const updated = recordAsrUsage({
          model,
          audioMs: metrics.audioMs || job.recordMs,
          connectMs: metrics.connectMs,
          recognizeMs: metrics.recognizeMs
        })
        saveAsrUsageStats(updated)
      } else {
        saveAsrUsageStats(getAsrUsageStats())
      }
      return { raw: applyHeardAs(said), engine: 'bailian' }
    } catch (err) {
      console.warn(`bailian(${model}) recognition failed:`, err)
      const errMsg = err instanceof Error ? err.message : String(err)
      saveAsrUsageStats(recordAsrUsage({ model, audioMs: 0, error: errMsg }))
      const fb = getBailianFallbackModel()
      if (fb && fb !== 'local' && fb !== model) {
        try {
          const pcm = job.pcm ?? (await decodeInBar(job.audio))
          if (pcm) {
            const fbText = await transcribeBailianPcm(key, pcm, {
              model: fb,
              vocabularyId: getCachedBailianVocabularyId(key, fb),
              corpusTerms: isQwenRealtimeModel(fb) ? bailianCorpusTermsForCurrentSubject() : undefined
            })
            saveAsrUsageStats(getAsrUsageStats())
            return { raw: applyHeardAs(fbText), engine: 'bailian' }
          }
        } catch (fbErr) {
          console.warn(`bailian fallback(${fb}) also failed:`, fbErr)
        }
      }
      if (err instanceof ApiError && (err.kind === 'auth' || err.kind === 'rate_limit') && !bailianKeyWarned) {
        bailianKeyWarned = true
        showAlert({
          id: 'bailian-key',
          title: err.kind === 'auth' ? '阿里云百炼的 key 用不了' : '阿里云百炼额度或余额不足',
          description: '这次先用本机识别了。请在设置里检查阿里云百炼配置。',
          actions: [{ label: '打开设置', action: 'open-settings', primary: true }]
        })
      } else if (err instanceof ApiError && err.kind === 'network' && !bailianKeyWarned && !SELFTEST_WAV) {
        void apiRequest(bailianCompatEndpoint(key), '/models', { method: 'GET' }, { timeoutMs: 5000, attempts: 1 }).catch((e) => {
          if (e instanceof ApiError && e.kind === 'auth' && !bailianKeyWarned) {
            bailianKeyWarned = true
            showAlert({
              id: 'bailian-key',
              title: '阿里云百炼的 key 用不了',
              description: '这次先用本机识别了。请在设置里检查阿里云百炼配置。',
              actions: [{ label: '打开设置', action: 'open-settings', primary: true }]
            })
          }
        })
      }
    }
  }
  const cloud = engine === 'siliconflow' && Boolean(getSiliconflowKey())
  if (cloud || ((engine === 'local' || engine === 'bailian') && !localAsrFailed())) {
    const reference = whisperReference(job)
    const finish = async (said: string, from: AsrEngine): Promise<Recognized> => {
      const t = performance.now()
      // SenseVoice often writes English as Chinese sounds (「我可巴得」 for WorkBuddy), so
      // Whisper is asked even when no letters came back, but then only briefly: past ~17 s
      // of speech it is back first anyway, a short clip waits up to NO_LETTERS_WAIT_MS more.
      const wait = /[A-Za-z]/.test(said)
        ? reference
        : Promise.race([reference, new Promise<null>((r) => setTimeout(() => r(null), NO_LETTERS_WAIT_MS))])
      const heard = job.cancelled ? null : await wait
      const waitedMs = performance.now() - t
      return { raw: applyHeardAs(fixEnglishCase(said, getDb().terms())), engine: from, heard, waitedMs }
    }
    try {
      if (cloud) return await finish(await transcribeSiliconFlow(getSiliconflowKey(), job.audio, job.mimeType), 'siliconflow')
      return await finish(await transcribeOnDevice(job), 'local')
    } catch (err) {
      if (cloud) {
        console.warn('siliconflow recognition failed, using the local model', err)
        // A bad key won't fix itself: say so once, otherwise every dictation quietly loads the local model.
        if (err instanceof ApiError && err.kind === 'auth' && !sfKeyWarned) {
          sfKeyWarned = true
          showAlert({
            id: 'sf-key',
            title: '硅基流动的 key 用不了',
            description: '这次先用本机识别了。请在设置里重新填写 key。',
            actions: [{ label: '打开设置', action: 'open-settings', primary: true }]
          })
        }
        try {
          return await finish(await transcribeOnDevice(job), 'local')
        } catch (localErr) {
          console.warn('local recognition failed too', localErr)
        }
      }
      if (!getApiKey()) throw err
      console.warn('recognition failed, using Groq Whisper', err)
    }
  }
  const apiKey = getApiKey()
  if (!apiKey) throw new ApiError('还没填 Groq API key，无法使用云端识别', 'auth', 'Groq')
  const { text, rawText } = await transcribe(apiKey, job.audio, {
    mimeType: job.mimeType,
    prompt: buildWhisperPrompt(dictionaryText())
  })
  if (rawText !== text) console.info('dropped hallucinated text:', rawText)
  return { raw: applyHeardAs(text), engine: 'groq' }
}

// The audio file is written once per dictation, alongside recognition.
const savedAudio = new Map<string, Promise<string | null>>()
function audioFileFor(job: Job): Promise<string | null> {
  if (job.skipSaveAudio || !keepHistory() || !job.audio.byteLength) return Promise.resolve(null)
  let p = savedAudio.get(job.id)
  if (!p) {
    p = saveRecording(job.id, job.audio).catch((err) => (console.warn('save audio failed', err), null))
    savedAudio.set(job.id, p)
  }
  return p
}

function baseRow(job: Job, audioPath: string | null) {
  return {
    id: job.id,
    mode: job.mode,
    appName: job.ctx?.appName ?? null,
    title: job.ctx?.title ?? null,
    scene: job.ctx?.scene ?? null,
    durationMs: job.recordMs,
    voicedMs: job.voice.voicedMs,
    peakRms: job.voice.peakRms,
    audioPath,
    createdAt: job.createdAt
  }
}

// 口述: 统一走 v0.5.0 三链路学科语音处理管道（本地学科规则 + 可选大模型整理 / 多模态直出），
// 任何云端失败均自动保底回退本地规则结果，绝不丢字。
async function refineDictation(
  job: Job,
  { raw, heard }: Recognized,
  requestedRefine?: RefineMode,
  source: 'local_mic' | 'phone_mic' = 'local_mic'
): Promise<{ out: Output; snapshot: SpeechResultSnapshot; command?: VoiceCommandAction }> {
  const speechCfg = getSubjectSpeechConfig()
  const overrideProcessMode =
    requestedRefine === 'raw'
      ? speechCfg.processMode === 'raw'
        ? 'raw'
        : 'local_rules'
      : requestedRefine === 'ai'
        ? speechCfg.processMode === 'ai_polish'
          ? 'ai_polish'
          : 'hybrid_ai'
        : !getCloudRefineEnabled() && (speechCfg.processMode === 'hybrid_ai' || speechCfg.processMode === 'ai_polish')
          ? 'local_rules'
          : speechCfg.processMode

  const res = await runSubjectSpeechPipeline({
    source,
    rawTranscript: raw,
    pcmSamples: job.pcm,
    focusContext: job.ctx,
    config: speechCfg,
    userHotwords: getDb().terms(),
    inputBefore: await job.inputBefore,
    heard,
    refineNotes: getRefineNotes(),
    overrideProcessMode
  })
  publishSpeechSnapshot(res.snapshot)
  // 空结果代表过滤掉的气口或无声段，不能再用未整理的原文覆盖。
  const finalOut = applyHeardAs(res.snapshot.finalText)
  const out: Output = {
    text: finalOut,
    prompt: raw,
    model: res.snapshot.aiText ? res.snapshot.pipelineMode : '',
    askResult: null,
    selectedText: null,
    fallback: res.snapshot.aiFallbackReason ?? undefined
  }
  return { out, snapshot: res.snapshot, command: res.command }
}

// 手机「传文字」模式统一走 v0.5.0 学科语音处理管道（覆盖学科规则 + 可选 AI 纠错/润色，失败保底回退本地结果）。
async function refineTextMessage(
  raw: string,
  focusCtx: FocusContext | null,
  inputBeforeText: string | null,
  wantAi: boolean
): Promise<{ text: string; refined: boolean; model: string; fallback: string | null; snapshot: SpeechResultSnapshot }> {
  const speechCfg = getSubjectSpeechConfig()
  const overrideProcessMode = wantAi
    ? speechCfg.processMode === 'ai_polish'
      ? 'ai_polish'
      : 'hybrid_ai'
    : speechCfg.processMode === 'raw'
      ? 'raw'
      : 'local_rules'
  const res = await runSubjectSpeechPipeline({
    source: 'phone_text',
    rawTranscript: raw,
    focusContext: focusCtx,
    config: speechCfg,
    userHotwords: getDb().terms(),
    inputBefore: inputBeforeText,
    refineNotes: getRefineNotes(),
    overrideProcessMode
  })
  publishSpeechSnapshot(res.snapshot)
  const finalText = applyHeardAs(res.snapshot.finalText || raw)
  return {
    text: finalText,
    refined: Boolean(res.snapshot.aiText) && !res.snapshot.aiFallbackReason,
    model: res.snapshot.aiText ? 'hybrid-ai' : 'local-rules',
    fallback: res.snapshot.aiFallbackReason ?? null,
    snapshot: res.snapshot
  }
}

// For perf.log: which services failed and how, never the message.
const failures = (errs: unknown[]): string =>
  errs.map((e) => (e instanceof ApiError ? `${(e.provider || 'service').replace(/\s+/g, '')}:${e.kind}` : 'other')).join(',')

// 翻译: the transcript in the language picked on the bar. Pasting the
// untranslated words would be wrong, so a failure shows the retry card instead.
async function translate(job: Job, { raw, heard }: Recognized): Promise<Output> {
  const lang = findLanguage(getTranslateTarget()?.active ?? '')
  if (!lang) throw new ApiError('未选择目标语言', 'auth')
  const system = buildTranslatePrompt(job.ctx, dictionaryText(), lang, await job.inputBefore, heard)
  const res = await chatWithFallback(refineTargets(raw.length), system, raw, {
    longText: raw.length > LONG_TEXT_CHARS,
    maxTokens: Math.ceil(raw.length * 2) + 300
  })
  if (!res.text) throw new Error('翻译结果为空')
  return {
    text: res.text,
    prompt: raw,
    model: res.target.model,
    askResult: null,
    selectedText: null,
    fallback: failures(res.errors)
  }
}

// 问任何问题: rewrite the selection in place, or answer a question about it on the
// card (processRecording makes sure there is a selection). SenseVoice's
// transcript (no punctuation when local) is tidied for display meanwhile. With
// English in it the tidy-up also fixes misheard words (「MC C P」), so the question waits for it.
async function askAnything(job: Job, { raw, engine, heard }: Recognized): Promise<Output> {
  const selectedText = (await job.selection) ?? ''
  const tidy =
    engine !== 'groq' && needsRefine(raw, engine === 'siliconflow' || engine === 'bailian')
      ? chatWithFallback(refineTargets(raw.length), buildRefineSystemPrompt(null, dictionaryText(), null, heard), raw)
          .then((r) => r.text || raw)
          .catch(() => raw)
      : Promise.resolve(raw)
  const res = await chatWithFallback(
    refineTargets(raw.length),
    buildAskSelectionPrompt(job.ctx),
    askUserMessage(heard ? await tidy : raw, selectedText),
    {
      wrapTag: '',
      temperature: 0.5,
      timeoutMs: 30_000,
      maxTokens: Math.ceil(selectedText.length * 2) + 600
    }
  )
  const reply = parseAskReply(res.text)
  if (!reply.text) throw new Error('回答为空')
  return {
    text: reply.text,
    prompt: await tidy,
    model: res.target.model,
    askResult: reply.kind,
    selectedText,
    fallback: failures(res.errors)
  }
}

// Self-test: let the answer card render, optionally screenshot it.
async function selftestCardShot(): Promise<void> {
  await new Promise((r) => setTimeout(r, 2000))
  const card = getCard()
  const shots = process.env.REA_SELFTEST_SHOTS
  console.log(`  card: ${card?.isVisible() ? `visible ${JSON.stringify(card.getBounds())}` : 'NOT VISIBLE'}`)
  if (card && shots) await writeFile(join(shots, '4-answer-card.png'), (await card.webContents.capturePage()).toPNG())
}

// Self-test: the bar after it settles back to idle (the handle, or nothing when it is turned off).
async function selftestIdleShot(): Promise<void> {
  const shots = process.env.REA_SELFTEST_SHOTS
  if (!shots) return
  setView({ kind: 'done' }) // what a real paste does next
  await new Promise((r) => setTimeout(r, 1500))
  await writeFile(join(shots, '5-idle.png'), (await bar.webContents.capturePage()).toPNG())
}

// Returns an error message for the hub when a retry fails; null on success.
async function processRecording(job: Job): Promise<string | null> {
  busy = true
  currentJob = job
  const forDraft = !job.fromHub && !SELFTEST_WAV && job.mode === 'dictate' && collectingDraft()
  if (!job.fromHub) setView(processingView(job.mode))
  const audioFile = audioFileFor(job)
  // perf.log: what each stage cost, written however the job ends (fields: diagnostics.ts).
  // A retry or 撤销 of this job runs again without the stop timings.
  const stoppedAt = job.stoppedAt
  const perf: Record<string, PerfValue> = {
    rec: job.recordMs,
    mic: job.voice.micOpenMs,
    stop: job.stopMs,
    asr: null,
    whisper: null,
    live: null,
    tidy: null,
    refine: null,
    model: null,
    fallback: null,
    paste: null,
    wait: null,
    lag: null,
    chars: null,
    result: 'cancelled'
  }
  job.stoppedAt = job.stopMs = undefined
  try {
    let t = performance.now()
    const rec = await recognize(job)
    const { raw, engine } = rec
    const transcribeMs = performance.now() - t
    perf.asr = `${engine}:${Math.round(transcribeMs - (rec.waitedMs ?? 0))}`
    perf.whisper = rec.waitedMs
    if (job.cancelled) return null
    // 问任何问题 with nothing selected: what was said is typed like a dictation.
    if (job.mode === 'ask' && !(await job.selection)) job.mode = 'dictate'
    // REA_SELFTEST_CANCEL=refining: Esc while the text is being refined
    if (SELFTEST_WAV && process.env.REA_SELFTEST_CANCEL === 'refining' && !job.fromHub && !selftestCancelled) selftestCancel()
    // 保护单字母、单数字或单数学符号不被误过滤为无有效语音
    if (!raw || !isMeaningfulTranscript(raw, job.voice.peakRms)) {
      perf.result = 'no-speech'
      if (job.fromHub) return '没有检测到语音'
      setView({ kind: 'idle' })
      showAlert({ title: '没有检测到语音', description: '请靠近麦克风再说一次。', autoHideMs: 3000 })
      return null
    }
    // Only 「嗯」「呃」: nothing to type, so neither the model nor the paste is bothered.
    if (job.mode === 'dictate' && isFillerOnly(raw, job.ctx?.scene ?? 'other')) {
      perf.result = 'filler'
      if (job.fromHub) return '只听到了语气词'
      setView({ kind: 'idle' })
      showAlert({ title: '只听到了语气词', description: '这次没有输入任何内容。', autoHideMs: 3000 })
      return null
    }
    // Pre-snapshot the clipboard in parallel with refine so heavy payloads (4K images,
    // Office ranges) don't stall Ctrl+V; reused only if the clipboard sequence is unchanged.
    const preparedPaste = !forDraft && !job.fromHub && !SELFTEST_WAV ? preparePaste() : null
    t = performance.now()
    let pendingConfirm = false
    let out: Output
    if (forDraft) {
      out = { text: raw, prompt: raw, selectedText: null, askResult: null, model: '' }
    } else if (job.mode === 'translate') {
      out = await translate(job, rec)
    } else if (job.mode === 'ask') {
      out = await askAnything(job, rec)
    } else {
      const dictRes = await refineDictation(job, rec, undefined, 'local_mic')
      if (dictRes.command) {
        const msg = handleVoiceCommandAction(dictRes.command)
        setView({ kind: 'idle' })
        showAlert({ id: 'voice-cmd', title: msg, autoHideMs: 2500 })
        return null
      }
      out = dictRes.out
      if (!out.text.trim()) {
        setView({ kind: 'idle' })
        return null
      }
      pendingConfirm = dictRes.snapshot.pendingConfirm
    }
    const refineMs = performance.now() - t
    Object.assign(perf, { refine: refineMs, model: out.model, fallback: out.fallback })
    if (job.cancelled) return null
    // What the user waited: stopping talking until the text is typed (or the answer shows).
    const delivered = () => stoppedAt && (perf.wait = Date.now() - stoppedAt)
    if (!job.fromHub) {
      if (forDraft) {
        setView({ kind: 'idle' })
        deliverDraftPart(raw)
      } else if (out.askResult === 'answer') {
        showAnswerCard({ prompt: out.prompt, selectedText: out.selectedText, answer: out.text })
        setView({ kind: 'done' })
      } else if (pendingConfirm && !SELFTEST_WAV) {
        setView({ kind: 'idle' })
        manualCopyAlert(out.text, '已开启「确认后输入」', '可在主页查看原文/本地/AI 对比并确认粘贴，或点击下方直接复制。')
      } else if (!SELFTEST_WAV) {
        lastPastedTextForUndo = out.text
        t = performance.now()
        const seq = recordingSeq
        const checkMissed = getPasteMissedAlert()
        let keySeqAtPaste = userKeySeq
        await pasteText(out.text, {
          prepared: preparedPaste,
          before: checkMissed
            ? () => {
                keySeqAtPaste = userKeySeq
                return focusInfo(PASTE_CHECK_CHARS)
              }
            : undefined,
          landed: checkMissed ? (was) => checkPaste(was, out.text, keySeqAtPaste) : undefined,
          pressed: () => ((perf.paste = performance.now() - t), delivered()),
          onSettled: (landed) => {
            if (seq !== recordingSeq) return // user already started a new dictation
            if (landed === false && getPasteMissedAlert()) pasteMissedAlert(out.text)
            else if (job.mode === 'dictate') void trackPaste(out.text)
          }
        })
        setView({ kind: 'done' })
      }
    }
    if (perf.wait === null) delivered()
    perf.chars = out.text.length
    perf.result = 'ok'
    pending = null
    if (keepHistory()) {
      try {
        getDb().saveHistory({
          ...baseRow(job, await audioFile),
          status: 'ok',
          rawText: job.mode === 'ask' ? out.prompt : raw,
          refinedText: out.text,
          asrEngine: engine,
          model: out.model,
          transcribeMs: Math.round(transcribeMs),
          refineMs: Math.round(refineMs),
          error: null,
          selectedText: out.selectedText,
          askResult: out.askResult
        })
        notifyHub('history')
      } catch (err) {
        console.warn('history write failed', err)
      }
    }
    if (SELFTEST_WAV) {
      // 关于 → 诊断信息 as a user would copy it; this run's perf line is written after, so it lists earlier runs.
      if (!job.fromHub) console.log(`--- diagnostics ---\n${await diagnostics()}\n---`)
      // REA_SELFTEST_RETRY=1: then retry the saved recording as 历史记录 → 重试 would.
      const retryNext = process.env.REA_SELFTEST_RETRY && !job.fromHub
      console.log(`SELFTEST ${job.fromHub ? 'RETRY ' : ''}OK
  mode: ${job.mode}${out.askResult ? ` → ${out.askResult}` : ''}${out.selectedText ? ` (selection: ${out.selectedText.slice(0, 40)})` : ''}
  engine: ${engine} ${Math.round(transcribeMs)}ms
  ${job.mode === 'dictate' ? 'refine' : job.mode}: ${out.model || '(skipped)'} ${Math.round(refineMs)}ms
  transcript: ${raw}${rec.heard ? `\n  reference:  ${rec.heard}` : ''}
  output:     ${out.text}
  voice: ${JSON.stringify(job.voice)}
  history: ${getDb().listHistory('all', 0, 1000).length} rows, today ${getDb().stats().last7.at(-1)?.words} words`)
      if (retryNext)
        setTimeout(() => {
          void retryFromHistory(job.id).then((err) => err && (console.log(`SELFTEST FAIL: retry ${err}`), app.exit(1)))
        }, 0)
      else if (out.askResult === 'answer' && !job.fromHub) void selftestCardShot().then(() => app.exit(0))
      else void selftestIdleShot().then(() => app.exit(0))
    }
    return null
  } catch (err) {
    if (job.cancelled) return null
    perf.result = `error:${err instanceof ApiError ? err.kind : 'other'}`
    const { retry, ...alert } = alertFor(err)
    if (keepHistory()) {
      try {
        getDb().saveHistory({
          ...baseRow(job, await audioFile),
          status: 'error',
          rawText: '',
          refinedText: '',
          asrEngine: null,
          model: null,
          transcribeMs: null,
          refineMs: null,
          error: err instanceof Error ? err.message : String(err)
        })
        notifyHub('history')
      } catch (e) {
        console.warn('history write failed', e)
      }
    }
    if (job.fromHub) return alert.description ?? alert.title
    if (retry) pending = job
    setView({ kind: 'error' })
    showAlert({ id: 'dictation-error', ...alert })
    if (err instanceof ApiError && err.kind === 'auth') openHub('models')
    return null
  } finally {
    // A cancelled job already handed the bar back; a newer one may be running.
    if (currentJob === job) {
      currentJob = null
      busy = false
    }
    savedAudio.delete(job.id)
    if (!job.fromHub) {
      perf.lag = loopDelay.max / 1e6
      const reads = job.live?.reads.stats()
      if (reads?.runs) perf.live = `${reads.runs}/${reads.maxMs}`
      const tidied = job.live?.tidy?.stats()
      if (tidied?.total) perf.tidy = `${tidied.ok}/${tidied.total}`
      appendLog('perf.log', perfLine(job.mode, perf))
    }
  }
}

// The longest the main process went unresponsive since the dictation began (perf.log
// 「lag」): a stalled main thread is what makes the bar feel stuck.
const loopDelay = monitorEventLoopDelay({ resolution: 20 })
loopDelay.enable()

const PASTE_RETRY_WAIT_MS = 500
const PASTE_MISSED_AUTOHIDE_MS = 10_000

// Read the box again after Ctrl+V; a slow app gets one more look before we call it a miss.
// Any physical key press after before-paste (e.g. quick Enter to send) makes the check
// uncertain so we never pop up a false miss card.
async function checkPaste(was: FocusInfo | null, text: string, keySeqAtPaste: number): Promise<boolean | null> {
  if (!was) return logPasteCheck(null, null, null, 'no-before'), null
  if (userKeySeq !== keySeqAtPaste) return logPasteCheck(was, null, null, 'user-key'), null
  let now = await focusInfo(PASTE_CHECK_CHARS)
  let landed = pasteLanded(was, now, text, platform.notText)
  if (landed === false) {
    if (userKeySeq !== keySeqAtPaste) return logPasteCheck(was, now, null, 'user-key'), null
    await new Promise((r) => setTimeout(r, PASTE_RETRY_WAIT_MS))
    if (userKeySeq !== keySeqAtPaste) return logPasteCheck(was, now, null, 'user-key'), null
    now = await focusInfo(PASTE_CHECK_CHARS)
    landed = pasteLanded(was, now, text, platform.notText)
    if (landed === false && userKeySeq !== keySeqAtPaste) return logPasteCheck(was, now, null, 'user-key'), null
  }
  logPasteCheck(was, now, landed)
  return landed
}

// userData/paste-check.log: one line per paste with what the check saw (control type,
// window class, whether text was readable/empty), never the text itself. For tuning pasteLanded.
function logPasteCheck(was: FocusInfo | null, now: FocusInfo | null, landed: boolean | null, reason?: string): void {
  const show = (f: FocusInfo | null) =>
    f
      ? `${f.type ?? '?'}/${f.cls ?? '?'}/${f.text === undefined ? 'no-text' : f.text === '' ? 'empty' : 'text'}${f.pid === was?.pid ? '' : '/other-app'}`
      : 'none'
  appendLog(
    'paste-check.log',
    `${landed === null ? 'unknown' : landed ? 'landed' : 'missed'} before=${show(was)} after=${show(now)}${reason ? ` (${reason})` : ''}`
  )
}

// userData/bar.log: times the bar had to be brought back before a dictation, and
// GPU process crashes (a transparent window can stop drawing after one).
const logBar = (what: string) => appendLog('bar.log', what)

// One timestamped line to a log in userData; the file starts over past 64 KB.
function appendLog(name: string, text: string): void {
  const file = join(app.getPath('userData'), name)
  const line = `${new Date().toISOString()} ${text}\n`
  void stat(file)
    .then((st) => (st.size > 64_000 ? writeFile(file, line) : appendFile(file, line)))
    .catch(() => appendFile(file, line))
    .catch((err) => console.warn(`${name} failed`, err))
}

// The 「复制最后的转录」 card: the text in quotes and a 复制 button. Auto-hides
// (pausing on hover) and leaves the clipboard alone until asked.
let missedText = ''
function pasteMissedAlert(text: string): void {
  missedText = text
  showAlert({
    id: 'paste-missed',
    title: '复制最后的转录',
    quote: text.replace(/\s+/g, ' ').trim(),
    actions: [{ label: '复制', action: 'copy-last', doneLabel: '已复制' }],
    autoHideMs: PASTE_MISSED_AUTOHIDE_MS
  })
}

// 焦点切换或目标不可编辑时：绝不执行 Ctrl+V，显示完整结果并提供手动复制。
function manualCopyAlert(text: string, title: string, description?: string): void {
  missedText = text
  showAlert({
    id: 'paste-missed',
    title,
    description,
    quote: text,
    actions: [{ label: '复制全文', action: 'copy-last', doneLabel: '已复制' }],
    autoHideMs: 20_000
  })
}

// Self-test of Esc while processing (REA_SELFTEST_CANCEL), then 撤销 three seconds later.
let selftestCancelled = false
function selftestCancel(): void {
  selftestCancelled = true
  console.log(`  cancel while processing: ${cancelProcessing() ? 'cancelled' : 'NOT CANCELLED'}`)
  setTimeout(() => (console.log('  undo cancel'), onBarAction('undo-cancel')), 3000)
}

// Esc after stopping: drop the dictation in flight. 撤销 runs it again.
function cancelProcessing(): boolean {
  if (currentJob?.fromHub) return false // a retry from 历史记录 isn't on the bar
  if (currentJob) {
    currentJob.cancelled = true
    currentJob.bailian?.abort()
    currentJob.bailian = null
    cancelledJob = currentJob
    currentJob = null
  } else {
    cancelBeforeJob = true
    cancelledJob = null
  }
  busy = false
  setView({ kind: 'idle' })
  showAlert({ id: 'cancelled', title: '转录已取消', actions: [{ label: '撤销', action: 'undo-cancel' }], autoHideMs: 5000 })
  return true
}

// The floating bar decodes webm for us (the main process has no audio decoder).
const decodeWaiters = new Map<string, (pcm: Float32Array | null) => void>()
function decodeInBar(audio: ArrayBuffer): Promise<Float32Array | null> {
  const reqId = randomUUID()
  return new Promise((resolve) => {
    decodeWaiters.set(reqId, resolve)
    bar.webContents.send(IPC.decodeAudio, reqId, audio)
    setTimeout(() => decodeWaiters.delete(reqId) && resolve(null), 15_000)
  })
}

// 历史记录 → 重试: run a saved recording through recognition again, update the row.
async function retryFromHistory(id: string): Promise<string | null> {
  if (busy) return '仍在处理您的上一个转录'
  const row = getDb().getHistory(id)
  if (!row?.audioPath) return '这条记录的音频已过期（保留 30 天），无法重试'
  const buf = await readFile(row.audioPath).catch(() => null)
  if (!buf) return '找不到这条记录的音频文件'
  const audio = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer
  const engine = getAsrEngine()
  const pcm = engine === 'local' || engine === 'bailian' ? await decodeInBar(audio) : null
  return processRecording({
    id,
    createdAt: row.createdAt,
    audio,
    mimeType: 'audio/webm;codecs=opus',
    pcm,
    pcmSource: pcm ? 'decoded' : undefined,
    ctx: row.appName ? { appName: row.appName, title: row.title ?? '', scene: (row.scene as Scene) ?? 'other' } : null,
    mode: row.mode,
    recordMs: row.durationMs,
    voice: { voicedMs: row.voicedMs ?? 0, peakRms: row.peakRms ?? 0 },
    fromHub: true,
    selection: Promise.resolve(row.selectedText ?? null)
  })
}

const translateChip = (m: DictationMode) => (m === 'translate' ? (getTranslateTarget() ?? undefined) : undefined)

// Best-effort background sync of the user's dictionary to DashScope hotwords.
function triggerBailianVocabSync(): void {
  if (SELFTEST_WAV || getAsrEngine() !== 'bailian') return
  const key = getBailianKey()
  if (!key) return
  void syncBailianVocabulary(key, getBailianModel(), getDb().terms(), setBailianVocab)
}

function abortBailianStream(): void {
  if (!bailianStream) return
  bailianStream.abort()
  bailianStream = null
}

// Stream 16 kHz PCM while the user talks:
// - bailian: real-time DashScope WebSocket with native punctuated live captions.
// - local + 流式输出 on: live captions + light tidy, settled chunks reused on stop.
// - local + 流式输出 off: quiet background chunking every 12–25 s, reused on stop.
// Returns whether the bar should stream the mic to us.
function startAudioStream(onPartial?: (settled: string, tail: string) => void, enableLiveTidy?: boolean): boolean {
  stopLivePreview(false)
  abortBailianStream()
  const engine = getAsrEngine()
  if (engine === 'bailian' && getBailianKey()) {
    const key = getBailianKey()
    const model = getBailianModel()
    const showPreview = getLivePreview()
    const rules = getDb().replacements()
    const speech = getSubjectSpeechConfig()
    const clean = (text: string) => {
      const replaced = applyReplacements(text, rules)
      return speech.enableOralCleanup && speech.processMode !== 'raw'
        ? cleanOralFillers(replaced, speech.personalStyle, speech.enableAutoFormat)
        : replaced
    }
    const t0 = Date.now()
    bailianStream = createBailianStream({
      apiKey: key,
      formatPauses: speech.enableAutoFormat && speech.processMode !== 'raw' && speech.personalStyle !== 'raw_spoken',
      model,
      vocabularyId: getCachedBailianVocabularyId(key, model),
      corpusTerms: isQwenRealtimeModel(model) ? bailianCorpusTermsForCurrentSubject() : undefined,
      onText: showPreview
        ? (settled, tail) => {
            if (view.kind !== 'recording' && view.kind !== 'processing') return
            const text = displayText(settled.map(clean), [], clean(tail))
            if (SELFTEST_WAV) console.log(`  live ${((Date.now() - t0) / 1000).toFixed(1)}s: ${text.settled}｜${text.tail}`)
            bar.webContents.send(IPC.liveText, text)
            onPartial?.(text.settled, text.tail)
          }
        : undefined
    })
    return true
  }
  if (engine !== 'local' || localAsrFailed()) return false
  if (!getLivePreview()) {
    live = createLivePreview(transcribeLocal, () => {}, { preview: false })
    return true
  }
  const terms = getDb().terms()
  const rules = getDb().replacements()
  const clean = (text: string) => applyReplacements(fixEnglishCase(text, terms), rules)
  const t0 = Date.now()
  const sentences: string[] = [] // settled, cleaned once each
  let tail = ''
  const push = () => {
    // A read or tidy that finished after a cancel must not bring the text back.
    if (view.kind !== 'recording' && view.kind !== 'processing') return
    const text = displayText(sentences, tidy ? tidy.polished : [], tail)
    if (SELFTEST_WAV) console.log(`  live ${((Date.now() - t0) / 1000).toFixed(1)}s: ${text.settled}｜${text.tail}`)
    bar.webContents.send(IPC.liveText, text)
    onPartial?.(text.settled, text.tail)
  }
  // 仅当本次确实启用 AI 润色且存在已配置的润色服务时才启用 liveTidy，原样输出模式绝不外发片段文本。
  const allowTidy = (enableLiveTidy ?? getCloudRefineEnabled()) && refineTargets(0).length > 0
  const tidy = allowTidy ? (liveTidy = createLiveTidy(push)) : null
  live = createLivePreview(transcribeLocal, (settled, heard) => {
    for (let i = sentences.length; i < settled.length; i++) sentences.push(clean(settled[i]))
    tail = clean(heard)
    tidy?.update(sentences)
    push()
  })
  return true
}

function stopLivePreview(keepForJob = true): void {
  if (!live) {
    if (!keepForJob) lastLive = null
    return
  }
  lastLive = keepForJob ? { reads: live, tidy: liveTidy } : null
  liveStopped = live.stop()
  liveTidy?.stop()
  live = liveTidy = null
}

function recordingView(source: BarInputSource = activeInputSource): BarView {
  return {
    kind: 'recording',
    mode,
    handsFree,
    finishKey: shortcutLabel(getShortcuts()[mode]),
    startedAt: recordStartedAt,
    translate: translateChip(mode),
    source
  }
}

const processingView = (m: DictationMode, source: BarInputSource = activeInputSource): BarView => ({
  kind: 'processing',
  mode: m,
  translate: translateChip(m),
  source
})

// The card for when translate mode has nowhere to translate to.
function noLanguageAlert(): void {
  showAlert({
    id: 'no-language',
    title: '未选择目标语言',
    description: '在设置中选择目标语言以启用翻译。',
    actions: [{ label: '打开设置', action: 'add-language', primary: true }],
    autoHideMs: 3000
  })
}

// 「"辛禾" 已添加到您的词典」, with 撤销. A word already in the dictionary that only
// learned a new 常被识别成 says so too, or the fix would seem to have gone unnoticed.
function onLearned(r: Learned): void {
  lastLearned = r
  notifyHub('dictionary')
  triggerBailianVocabSync()
  const forms = r.heard.filter((h) => !r.words.includes(h.term))
  showAlert({
    id: 'learned',
    title: r.words.length
      ? `"${r.words.join('、')}" 已添加到您的词典`
      : `以后 ${forms.map((h) => `"${h.form}"`).join('、')} 会自动写成 ${[...new Set(forms.map((h) => `"${h.term}"`))].join('、')}`,
    actions: [{ label: '撤销', action: 'undo-learn' }],
    autoHideMs: 6000
  })
}

function undoLearn(): void {
  const db = getDb()
  const { words, heard } = lastLearned
  db.deleteWords(db.listWords('', 'auto').filter((w) => words.includes(w.term)).map((w) => w.id))
  for (const h of heard) if (!words.includes(h.term)) db.removeHeardAs(h.term, h.form)
  lastLearned = { words: [], heard: [] }
  notifyHub('dictionary')
  triggerBailianVocabSync()
}

// 语音输入时静音: mute the speakers once the start cue has played, unless
// they already are muted (then they stay as the user left them).
function scheduleMute(seq: number): void {
  if (!getMuteWhileDictating() || SELFTEST_WAV) return
  const stillRecording = () => seq === recordingSeq && view.kind === 'recording'
  setTimeout(async () => {
    if (!stillRecording() || (await isMuted()) !== false || !stillRecording()) return
    if (!(await setMuted(true))) return
    mutedByUs = true
    setMutedByApp(true) // so a crash cannot leave the speakers muted
    if (!stillRecording()) void restoreAudio() // stopped while we were muting
  }, MUTE_AFTER_MS)
}

async function restoreAudio(): Promise<void> {
  if (!mutedByUs) return
  mutedByUs = false
  setMutedByApp(false)
  await setMuted(false)
}

// The key machine already counts this press as a start: unwind it quietly.
function refuseStart(): void {
  recordStartedAt = Date.now() // short enough that the cancel shows no 「撤销」 card
  setTimeout(() => keys.click('cancel'), 0)
}

// Read the selection while the user starts talking. A card the user clicked
// into would receive the Ctrl+C, so it steps aside first.
// 问任何问题 only works on a selection (asking with nothing selected was dropped):
// started with nothing selected, the recording is called off with a hint. Switched
// to mid-dictation, it simply stays a dictation (see processRecording).
function beginAsk(fromStart: boolean): void {
  if (getCard()?.isFocused()) closeAnswerCard()
  if (SELFTEST_WAV) {
    selection = Promise.resolve(process.env.REA_SELFTEST_SELECTION || null)
    return
  }
  // UI Automation reads the selection without touching the clipboard; apps it
  // cannot read fall back to Ctrl+C.
  const seq = recordingSeq
  selection = focusInfo()
    .then(async (info) => {
      if (info?.selection?.trim()) return info.selection
      const c = await getFocusContext()
      return copySelection(c?.appName ?? null)
    })
    .catch((err) => (console.warn('reading the selection failed', err), null))
  void selection.then((text) => {
    if (text || !fromStart || seq !== recordingSeq || view.kind !== 'recording' || mode !== 'ask') return
    refuseStart()
    setTimeout(() =>
      showAlert({
        id: 'no-selection',
        title: '先选中要修改的文字',
        description: `选中后再按 ${shortcutLabel(getShortcuts().ask)}，说出想怎么改。`,
        autoHideMs: 4000
      })
    )
  })
}

// 快捷键诊断与前台应用轻量缓存（绝不在钩子回调中做同步耗时 Win32 查询）
let cachedFrontAppName: string | null = null
let lastTriggerAt: number | null = null
let lastTriggerLabel: string | null = null
let lastTriggerAction: ShortcutAction | null = null
let lastShortcutFailure: string | null = null
let localRecordingLifecycle: RecordingLifecycleState = 'idle'
let mouseTestMode = false

const SUBJECT_CYCLE_ORDER: SubjectMode[] = ['daily', 'math', 'physics', 'chemistry', 'biology', 'auto']

const remoteFsm = createRemoteRecordingFsm({
  isPhoneConnected: () => Boolean(lanServer?.isPhoneConnected),
  sendTrigger: (action, triggerId, reason) => Boolean(lanServer?.sendRemoteTrigger(action, triggerId, reason)),
  onStateChange: (st, meta) => {
    if (st === 'awaiting_phone_ack') {
      placeBar(bar)
      raiseBar(bar)
      setView({ kind: 'processing', mode: 'dictate', source: 'phone-audio' })
    } else if (st === 'cancelled' || st === 'error') {
      if (meta?.reason) lastShortcutFailure = meta.reason
      if (view.kind === 'recording' || view.kind === 'processing') setView({ kind: 'idle' })
    }
  },
  onErrorNotice: (title, description) => {
    lastShortcutFailure = `${title}：${description}`
    setView({ kind: 'idle' })
    showAlert({
      id: 'phone-remote-error',
      title,
      description,
      actions: [{ label: '打开设置', action: 'open-settings', primary: true }],
      autoHideMs: 6000
    })
  },
  onForceResetInputMachine: () => {
    keys.forceReset()
  }
})

function currentRecordingLifecycleState(): RecordingLifecycleState {
  if (remoteFsm.state !== 'idle') return remoteFsm.state
  return localRecordingLifecycle
}

const keyHandlers: DictationKeyHandlers = {
  isBusy: () => busy || remoteFsm.state === 'recognizing' || remoteFsm.state === 'polishing',
  getFrontAppName: () => cachedFrontAppName,
  getEntries: () => getShortcutConfigV2().entries,
  onTriggerObserved: (entry) => {
    lastTriggerAt = Date.now()
    lastTriggerLabel = shortcutLabel(entry.keys)
    lastTriggerAction = entry.action
  },
  onAction: (action) => {
    switch (action) {
      case 'cancelRecording':
        if (parallelTap) cancelParallelSystemMicDictation()
        else if (remoteFsm.isActive()) remoteFsm.requestCancel('shortcut_cancel')
        else if (keys.phase !== 'idle') keys.click('cancel')
        else cancelProcessing()
        return
      case 'toggleRefine': {
        const next = !getCloudRefineEnabled()
        saveSettings({ cloudRefineEnabled: next })
        notifyHub('settings')
        showAlert({ id: 'toggle-refine', title: next ? '已开启 AI 润色' : '已关闭 AI 润色（仅本地）', autoHideMs: 2200 })
        return
      }
      case 'cycleSubject': {
        const cur = getSubjectSpeechConfig().subjectMode
        const next = SUBJECT_CYCLE_ORDER[(SUBJECT_CYCLE_ORDER.indexOf(cur) + 1) % SUBJECT_CYCLE_ORDER.length]
        const updated = saveSubjectSpeechConfig({ subjectMode: next })
        getHub()?.webContents.send(SPEECH_IPC.configChanged, updated)
        showAlert({ id: 'cycle-subj', title: `已切换学科模式：${next}`, autoHideMs: 2200 })
        return
      }
      case 'toggleVmicMute': {
        const next = !virtualMicState.muted
        setVmicMuted(next)
        virtualMicState = { ...virtualMicState, muted: next }
        bar?.webContents.send(LAN_IPC.vmicSetMuted, next)
        broadcastLanStatus()
        showAlert({ id: 'vmic-mute', title: next ? '通用麦克风已静音' : '通用麦克风已取消静音', autoHideMs: 2200 })
        return
      }
    }
  },
  onStart: (m) => {
    // 关键能力：当麦克风设为「手机麦克风（局域网）」时：
    // 1. 若手机「通用麦克风」正在推流，直接在电脑端 0ms 并行分流（Tee）音频给听写引擎，绝不中断通用麦，锁屏也可用！
    // 2. 若通用麦未在推流，改由 10 态 remoteFsm 发远程启动指令并等待手机 remote.ack；绝不自动回退蓝牙耳机麦克风。
    if (!SELFTEST_WAV && getMicrophoneId() === PHONE_MIC_ID) {
      if (virtualMicState.streaming && activeSystemMicSessionId) {
        if (!startParallelSystemMicDictation(m)) return refuseStart()
        return
      }
      const started = remoteFsm.requestStart()
      if (!started.ok) {
        lastShortcutFailure = started.reason || '手机远程启动失败'
      }
      return
    }
    const problem = SELFTEST_ASR_ONLY ? null : setupProblem()
    if (problem) {
      lastShortcutFailure = problem
      showAlert({
        id: 'setup',
        title: '还不能开始',
        description: problem,
        actions: [{ label: '打开设置', action: 'open-settings', primary: true }]
      })
      openHub('welcome')
      return refuseStart()
    }
    if (m === 'translate' && !getTranslateTarget()) {
      noLanguageAlert()
      return refuseStart()
    }
    void finishTracking()
    activeInputSource = 'local'
    localRecordingLifecycle = 'recording'
    mode = m
    handsFree = false
    selection = null
    inputBefore = SELFTEST_WAV
      ? Promise.resolve(process.env.REA_SELFTEST_INPUT || null)
      : focusInfo(INPUT_CONTEXT_CHARS).then((info) => info?.before ?? null)
    const seq = ++recordingSeq
    scheduleMute(seq)
    if (m === 'ask') beginAsk(true)
    recordStartedAt = Date.now()
    loopDelay.reset()
    warmUpConnections()
    ctx = null
    void getFocusContext().then((c) => {
      ctx = c
      if (c?.appName) cachedFrontAppName = c.appName
    })
    bar.webContents.send(IPC.clearAlert, null)
    placeBar(bar)
    const wrong = raiseBar(bar)
    if (wrong.length) logBar(`raised: ${wrong.join(',')}`)
    setView(recordingView())
    bar.webContents.send(IPC.startRecording, {
      seq,
      wantPcm: getAsrEngine() === 'local' || getAsrEngine() === 'bailian',
      streamPcm: startAudioStream(),
      sounds: getInteractionSounds(),
      deviceId: getMicrophoneId()
    })
  },
  onModeChange: (m) => {
    if (remoteFsm.isActive()) return
    if (m === 'translate' && !getTranslateTarget()) {
      noLanguageAlert()
      return keys.click('cancel')
    }
    mode = m
    if (parallelTap) parallelTap.mode = m
    if (m === 'ask' && !selection) beginAsk(false)
    setView(recordingView(parallelTap ? 'phone-audio' : 'local'))
  },
  onHandsFree: () => {
    handsFree = true
    if (!remoteFsm.isActive()) setView(recordingView(parallelTap ? 'phone-audio' : 'local'))
  },
  onStop: () => {
    if (!SELFTEST_WAV && parallelTap) {
      void stopParallelSystemMicDictation()
      return
    }
    if (!SELFTEST_WAV && (remoteFsm.isActive() || getMicrophoneId() === PHONE_MIC_ID)) {
      remoteFsm.requestStop()
      return
    }
    busy = true
    localRecordingLifecycle = 'recognizing'
    stoppedAt = Date.now()
    stopLivePreview(true)
    setView(processingView(mode))
    if (mutedByUs && getInteractionSounds()) {
      bar.webContents.send(IPC.stopRecording, false)
      const unmuted = Promise.race([restoreAudio(), new Promise((r) => setTimeout(r, STOP_CUE_WAIT_MS))])
      void unmuted.then(() => bar.webContents.send(IPC.playStopCue))
    } else {
      bar.webContents.send(IPC.stopRecording, true)
      void restoreAudio()
    }
  },
  onCancelProcessing: cancelProcessing,
  onCancel: () => {
    if (!SELFTEST_WAV && parallelTap) {
      cancelParallelSystemMicDictation()
      return
    }
    if (!SELFTEST_WAV && (remoteFsm.isActive() || getMicrophoneId() === PHONE_MIC_ID)) {
      remoteFsm.requestCancel('pc_cancel')
      return
    }
    localRecordingLifecycle = 'idle'
    cancelledJob = null
    stopLivePreview(false)
    abortBailianStream()
    void restoreAudio()
    bar.webContents.send(IPC.cancelRecording)
    setView({ kind: 'idle' })
    if (Date.now() - recordStartedAt >= UNDO_CANCEL_AFTER_MS)
      showAlert({
        id: 'cancelled',
        title: '转录已取消',
        actions: [{ label: '撤销', action: 'undo-cancel' }],
        autoHideMs: 5000
      })
  },
  onPasteLast: () => {
    const last = getDb().latestOk()
    if (last) void pasteText(last.refinedText || last.rawText)
  }
}
const keys = createDictationKeyMachine(getShortcuts, keyHandlers)
const capture = createShortcutCapture(getShortcuts, () => getShortcutConfigV2().entries)

function onBarAction(action: BarActionName): void {
  switch (action) {
    case 'pill-click':
      return keys.click('start')
    case 'finish':
      if (phoneSessionId && lanServer?.isPhoneConnected) {
        lanServer.sendRemoteTrigger('stop')
        return
      }
      return keys.click('finish')
    case 'cancel':
      if (phoneSessionId && lanServer?.isPhoneConnected) {
        lanServer.sendRemoteTrigger('cancel')
        return
      }
      return keys.click('cancel')
    case 'retry':
      if (pending && !busy) void processRecording(pending)
      return
    case 'undo-cancel':
      if (busy) return
      if (cancelledJob) {
        // cancelled while processing: run that dictation again
        const job = { ...cancelledJob, cancelled: false }
        cancelledJob = null
        return void processRecording(job)
      }
      busy = true
      setView(processingView(mode))
      bar.webContents.send(IPC.resendCancelled)
      return
    case 'open-settings':
      return openHub(setupProblem() ? 'welcome' : 'models')
    case 'add-language':
      return openHub('settings')
    case 'undo-learn':
      return undoLearn()
    case 'copy-last':
      return void clipboard.writeText(missedText)
    case 'install-update':
      void installUpdate()
      return
    case 'show-update':
      return openHub('about')
    case 'open-permissions':
      return openHub(setupProblem() ? 'welcome' : 'permissions')
  }
}

function wireIpc(): void {
  ipcMain.on(
    IPC.recordingDone,
    (_e, audio: ArrayBuffer, mimeType: string, voice: VoiceStats, pcm: Float32Array | null, pcmSource?: PcmSource) => {
      // Esc came between stopping and the audio arriving: keep it for 撤销, don't process.
      const cancelled = cancelBeforeJob
      cancelBeforeJob = false
      // 撤销 of a cancelled recording resends it later: no stop timings for that one.
      const stopped = stoppedAt && !cancelled ? stoppedAt : undefined
      stoppedAt = 0
      const jobLive = stopped ? lastLive : null
      lastLive = null
      const jobBailian = stopped ? bailianStream : null
      bailianStream = null
      if (cancelled) jobBailian?.abort()
      if (cancelled && (!audio.byteLength || voice.voicedMs < MIN_VOICED_MS)) return
      // Empty means the mic never started; its error is already on the bar.
      if (!audio.byteLength) {
        jobBailian?.abort()
        busy = false
        return setView({ kind: 'idle' })
      }
      if (voice.voicedMs < MIN_VOICED_MS) {
        jobBailian?.abort()
        busy = false
        console.info('skipped silent recording', voice)
        setView({ kind: 'idle' })
        return showAlert({ title: '没有检测到语音', description: '未输入任何内容。', autoHideMs: 2500 })
      }
      if (getSaveRecordings()) void saveBenchRecording(audio).catch((err) => console.warn('save recording failed', err))
      const job: Job = {
        id: randomUUID(),
        createdAt: Date.now(),
        audio,
        mimeType,
        pcm,
        pcmSource,
        ctx,
        mode,
        recordMs: Date.now() - recordStartedAt,
        voice,
        selection: mode === 'ask' ? selection : null,
        inputBefore,
        stoppedAt: stopped,
        stopMs: stopped && Date.now() - stopped,
        live: jobLive,
        bailian: cancelled ? null : jobBailian
      }
      if (cancelled) cancelledJob = job
      else void processRecording(job)
    }
  )
  ipcMain.on(IPC.livePcm, (_e, seq: number, pcm: Float32Array) => {
    if (seq !== recordingSeq) return
    live?.push(pcm)
    bailianStream?.push(pcm)
  })
  ipcMain.on(IPC.recordingFailed, (_e, message: string) => {
    stopLivePreview(false)
    abortBailianStream()
    void restoreAudio()
    busy = false
    keys.click('cancel')
    setView({ kind: 'error' })
    showAlert({
      id: 'mic',
      title: '麦克风不可用',
      description: `无法访问您的麦克风。可能是其他应用正在使用它，或者访问被系统或安全设置阻止。（${message}）`,
      actions: [{ label: '选择麦克风', action: 'open-settings' }],
      autoHideMs: 8000
    })
  })
  ipcMain.on(IPC.decodedAudio, (_e, reqId: string, pcm: Float32Array | null) => {
    decodeWaiters.get(reqId)?.(pcm)
    decodeWaiters.delete(reqId)
  })
  ipcMain.on(IPC.barAction, (_e, action: BarActionName) => onBarAction(action))
  // 翻译为 chip: switch language, mid-recording or while processing.
  ipcMain.on(IPC.translateTo, (_e, code: string) => {
    setTranslationActive(code)
    if (view.kind === 'recording') setView(recordingView())
    else if (view.kind === 'processing') setView(processingView(view.mode))
  })
  registerCardIpc()
  ipcMain.on(IPC.cardClose, () => closeAnswerCard())
  ipcMain.on(IPC.cardResize, (_e, height: number) => resizeCard(height))
  ipcMain.handle(IPC.copyText, (_e, text: string) => clipboard.writeText(text))
  ipcMain.on(IPC.barInteractive, (_e, interactive: boolean) => setBarInteractive(bar, interactive))
  ipcMain.on(IPC.barHitRects, (_e, rects: number[][]) => setBarHitRects(rects))
  ipcMain.handle(IPC.getSettings, () => getPublicSettings())
  ipcMain.handle(IPC.saveSettings, async (_e, input) => {
    const retention = getHistoryRetention()
    saveSettings(input)
    if (
      input.apiKey !== undefined ||
      input.customApiKey !== undefined ||
      input.customBaseUrl !== undefined ||
      input.customModel !== undefined ||
      input.upsertCustomService !== undefined ||
      input.removeCustomServiceId !== undefined ||
      input.activeRefineId !== undefined
    )
      resetLiveTidyCooldown()
    if (input.siliconflowKey !== undefined) sfKeyWarned = false
    if (
      input.bailianKey !== undefined ||
      input.bailianModel !== undefined ||
      input.customApiKey !== undefined ||
      input.customBaseUrl !== undefined ||
      input.upsertCustomService !== undefined ||
      input.removeCustomServiceId !== undefined
    )
      bailianKeyWarned = false
    nativeTheme.themeSource = getAppearance()
    bar.webContents.send(IPC.showIdleBar, getShowIdleBar())
    if (input.pasteMissedAlert === false) bar.webContents.send(IPC.clearAlert, 'paste-missed')
    if (getAsrEngine() === 'local') void preloadLocalAsr(modelsRoot()).catch(() => {})
    if (getAsrEngine() === 'bailian') triggerBailianVocabSync()
    if (getHistoryRetention() !== retention) {
      await pruneHistory()
      notifyHub('history')
    }
    lanServer?.pushHelloState()
    refreshTray()
    notifyHub('settings')
  })
  // 局域网手机互联 IPC（独立启停开关 + 指定单一本地网络接口监听）
  ipcMain.handle(LAN_IPC.getStatus, () => lanServer?.getStatus() ?? null)
  ipcMain.handle(LAN_IPC.setEnabled, async (_e, enabled: boolean) => {
    if (!lanServer) throw new Error('局域网服务模块未初始化')
    const want = Boolean(enabled)
    if (want) {
      const savedIp = getLanBindAddress()
      await lanServer.start(savedIp || undefined)
      setLanBindAddress(lanServer.currentBindAddress)
      setLanEnabled(true)
    } else {
      setLanEnabled(false)
      await lanServer.stop()
    }
    notifyHub('settings')
    return lanServer.getStatus()
  })
  ipcMain.handle(LAN_IPC.setBindAddress, async (_e, ip: string) => {
    if (!lanServer) throw new Error('局域网服务模块未初始化')
    await lanServer.setBindAddress(ip)
    setLanBindAddress(lanServer.currentBindAddress)
    notifyHub('settings')
    return lanServer.getStatus()
  })
  ipcMain.handle(LAN_IPC.refreshInterfaces, () => {
    if (!lanServer) throw new Error('局域网服务模块未初始化')
    return lanServer.refreshInterfaces()
  })
  ipcMain.handle(LAN_IPC.createPairing, async () => {
    if (!lanServer) throw new Error('局域网服务尚未初始化')
    return lanServer.createPairingSession()
  })
  ipcMain.handle(LAN_IPC.cancelPairing, () => lanServer?.cancelPairingSession())
  ipcMain.handle(LAN_IPC.revokeDevice, (_e, deviceId: string) => lanServer?.revokeDevice(deviceId) ?? false)
  ipcMain.handle(LAN_IPC.setPrimaryDevice, async (_e, deviceId: string) => {
    if (!lanServer) throw new Error('局域网服务模块未初始化')
    const target = lanServer.getStatus().connectedDevices?.find(d => d.id === deviceId)
    if (!target) throw new Error('目标设备已离线，请重新连接')
    const owner = lanServer.primaryDeviceId
    const session = activeSystemMicSessionId
    if (lanServer.isPhoneRecording && owner !== deviceId) {
      if (!virtualMicState.streaming) throw new Error('请先结束当前听写')
      const answer = await dialog.showMessageBox({
        type: 'question', buttons: ['切换', '取消'], defaultId: 1, cancelId: 1,
        message: '切换到 ' + target.name + '？',
        detail: '会停止当前通用麦及并行听写。请在新设备上主动开启供音。'
      })
      if (!lanServer) throw new Error('互联服务已停止')
      if (answer.response !== 0 || owner !== lanServer.primaryDeviceId || session !== activeSystemMicSessionId)
        return lanServer.getStatus()
      if (!lanServer.getStatus().connectedDevices?.some(d => d.id === deviceId)) throw new Error('目标设备已离线')
    }
    const st = lanServer.setPrimaryDevice(deviceId)
    notifyHub('settings')
    return st
  })
  ipcMain.handle(LAN_IPC.usbRefresh, () => lanServer?.refreshUsbBridge() ?? null)
  ipcMain.handle(LAN_IPC.usbEnableReverse, (_e, serial?: string) => lanServer?.enableUsbAdbReverse(serial) ?? null)
  ipcMain.handle(LAN_IPC.usbDisableReverse, () => lanServer?.disableUsbAdbReverse() ?? null)
  // 剪贴板与文件双向互传 IPC
  ipcMain.handle(TRANSFER_IPC.getState, () => lanServer?.getTransferState() ?? null)
  ipcMain.handle(TRANSFER_IPC.setClipboardSync, (_e, enabled: boolean) => {
    const next = Boolean(enabled)
    setClipboardSyncEnabled(next)
    universalClipboard?.saveConfig({ syncPcToPhone: next })
    const st = lanServer?.setClipboardSyncEnabled(next) ?? null
    notifyHub('transfer')
    return st
  })
  ipcMain.handle(TRANSFER_IPC.sendText, (_e, text: string) => {
    if (!lanServer) throw new Error('局域网服务尚未初始化')
    const clean = String(text ?? '')
    if (!clean.trim()) throw new Error('发送内容不能为空')
    return lanServer.sendTransferTextToPhone(clean, 'manual')
  })
  ipcMain.handle(TRANSFER_IPC.sendFiles, (_e, filePaths: string[]) => {
    if (!lanServer) throw new Error('局域网服务尚未初始化')
    const items: TransferItem[] = []
    for (const p of Array.isArray(filePaths) ? filePaths : []) {
      if (!p || typeof p !== 'string') continue
      const preview = buildFilePreviewIfImage(p)
      items.push(lanServer.sendTransferFileToPhone(p, preview))
    }
    return items
  })
  ipcMain.handle(TRANSFER_IPC.dropSendFiles, (_e, filePaths: string[]) => {
    if (!lanServer || !lanServer.isRunning || !lanServer.isPhoneConnected) {
      showAlert({
        id: 'drop-no-phone',
        title: '无法快传：当前没有在线的手机或平板',
        description: '请先开启手机互联并保持至少一台已配对设备在线。',
        actions: [{ label: '打开设置', action: 'add-language', primary: true }],
        autoHideMs: 4500
      })
      return { ok: false, count: 0, message: '没有已连接的手机或平板' }
    }
    const items: TransferItem[] = []
    for (const p of Array.isArray(filePaths) ? filePaths : []) {
      if (!p || typeof p !== 'string') continue
      try {
        const preview = buildFilePreviewIfImage(p)
        items.push(lanServer.sendTransferFileToPhone(p, preview, 'drag_drop'))
      } catch (err) {
        console.warn('drop send file failed', err)
      }
    }
    if (items.length > 0) {
      const onlineCount = lanServer.connectedDeviceCount
      showAlert({
        id: 'drop-sent',
        title: `已拖拽快传 ${items.length} 个文件`,
        description: onlineCount > 1 ? `已同步推送至 ${onlineCount} 台在线设备` : `已推送至 ${lanServer.getStatus().connectedDevice?.name ?? '手机'}`,
        autoHideMs: 2800
      })
      notifyHub('transfer')
      return { ok: true, count: items.length, message: `已快传 ${items.length} 个文件` }
    }
    return { ok: false, count: 0, message: '未能读取拖拽的文件（暂不支持直接拖入空文件夹）' }
  })
  ipcMain.handle(TRANSFER_IPC.pickAndSendFiles, async () => {
    if (!lanServer) throw new Error('局域网服务尚未初始化')
    const win = getHub()
    const opts = {
      title: '选择要发送到手机的文件',
      properties: ['openFile' as const, 'multiSelections' as const],
      filters: [
        { name: '常用互传文件（图片 / PDF / ZIP）', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'pdf', 'zip', '7z', 'rar', 'txt', 'md', 'docx', 'xlsx', 'pptx'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    }
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    if (res.canceled || !res.filePaths.length) return []
    const items: TransferItem[] = []
    for (const p of res.filePaths) {
      const preview = buildFilePreviewIfImage(p)
      items.push(lanServer.sendTransferFileToPhone(p, preview))
    }
    return items
  })
  ipcMain.handle(TRANSFER_IPC.retryItem, (_e, id: string) => {
    if (!lanServer) throw new Error('局域网服务尚未初始化')
    return lanServer.retryTransferItem(id)
  })
  ipcMain.handle(TRANSFER_IPC.deleteItem, (_e, id: string) => lanServer?.deleteTransferItem(id) ?? false)
  ipcMain.handle(TRANSFER_IPC.clearItems, () => lanServer?.clearTransferHistory())
  ipcMain.handle(TRANSFER_IPC.copyItemText, (_e, text: string) => {
    const t = String(text ?? '')
    universalClipboard?.suppressText(t)
    clipboard.writeText(t)
  })
  // v0.5.0 万能剪贴板 IPC
  ipcMain.handle(CLIPBOARD_IPC.list, (_e, q) => universalClipboard?.list(q) ?? [])
  ipcMain.handle(CLIPBOARD_IPC.stats, () => universalClipboard?.stats() ?? null)
  ipcMain.handle(CLIPBOARD_IPC.copyOnly, (_e, id: string) => universalClipboard?.copyOnly(id) ?? false)
  ipcMain.handle(CLIPBOARD_IPC.copyAndPaste, (_e, id: string) => universalClipboard?.copyAndPaste(id) ?? false)
  ipcMain.handle(CLIPBOARD_IPC.sendToPhone, (_e, id: string) =>
    universalClipboard?.sendItemToPhone(id) ?? { ok: false, message: '剪贴板模块未就绪' }
  )
  ipcMain.handle(CLIPBOARD_IPC.sendCurrentToPhone, () =>
    universalClipboard?.sendCurrentClipboardToPhone() ?? { ok: false, message: '剪贴板模块未就绪' }
  )
  ipcMain.handle(CLIPBOARD_IPC.toggleFavorite, (_e, id: string) => universalClipboard?.toggleFavorite(id) ?? null)
  ipcMain.handle(CLIPBOARD_IPC.togglePinned, (_e, id: string) => universalClipboard?.togglePinned(id) ?? null)
  ipcMain.handle(CLIPBOARD_IPC.deleteIds, (_e, ids: string[]) => universalClipboard?.deleteIds(ids) ?? 0)
  ipcMain.handle(CLIPBOARD_IPC.clearHistory, (_e, keepFavorites?: boolean) =>
    universalClipboard?.clearHistory(keepFavorites ?? true) ?? 0
  )
  ipcMain.handle(CLIPBOARD_IPC.cleanCache, (_e, includeNonFavImages?: boolean) =>
    universalClipboard?.cleanCache(Boolean(includeNonFavImages)) ?? { removedFiles: 0, freedBytes: 0 }
  )
  ipcMain.handle(CLIPBOARD_IPC.saveImageAs, (_e, id: string) =>
    universalClipboard?.saveImageAs(id) ?? { ok: false, message: '剪贴板模块未就绪' }
  )
  ipcMain.handle(CLIPBOARD_IPC.readImage, (_e, id: string) => universalClipboard?.readImageDataUrl(id) ?? null)
  ipcMain.handle(CLIPBOARD_IPC.getConfig, () => universalClipboard?.getConfig() ?? getUniversalClipboardConfig())
  ipcMain.handle(CLIPBOARD_IPC.saveConfig, (_e, patch: Partial<UniversalClipboardConfig>) => {
    const next = universalClipboard ? universalClipboard.saveConfig(patch) : saveUniversalClipboardConfig(patch)
    notifyHub('clipboard')
    return next
  })
  ipcMain.handle(CLIPBOARD_IPC.pauseSync, (_e, durationMs: number | 'forever') => {
    const next = universalClipboard ? universalClipboard.pauseFor(durationMs) : getUniversalClipboardConfig()
    notifyHub('clipboard')
    return next
  })
  ipcMain.handle(CLIPBOARD_IPC.resumeSync, () => {
    const next = universalClipboard ? universalClipboard.resume() : getUniversalClipboardConfig()
    notifyHub('clipboard')
    return next
  })
  ipcMain.on(CLIPBOARD_IPC.closePanel, () => {
    getHub()?.hide()
  })
  // v0.5.0 学科语音输入与词典增强 IPC
  ipcMain.handle(SPEECH_IPC.getConfig, () => getSubjectSpeechConfig())
  ipcMain.handle(SPEECH_IPC.saveConfig, (_e, patch: Partial<SubjectSpeechConfig>) => {
    const next = saveSubjectSpeechConfig(patch)
    getHub()?.webContents.send(SPEECH_IPC.configChanged, next)
    notifyHub('settings')
    return next
  })
  ipcMain.handle(SPEECH_IPC.getLastResult, () => lastSpeechSnapshot)
  ipcMain.handle(OCR_IPC.getLastResult, () => lastOcrResult)
  ipcMain.handle(OCR_IPC.recognize, (_e, req: OcrStemRequest) => executeStemOcr(req ?? {}, false))
  ipcMain.handle(
    OCR_IPC.pickAndRecognize,
    async (
      _e,
      opts?: { subject?: SubjectMode; format?: FormulaOutputFormat; delivery?: 'paste' | 'clipboard' | 'preview_only' }
    ) => {
      const win = getHub()
      const dlgOpts = {
        title: '选择要提取题干与公式的试卷照片或截图',
        properties: ['openFile' as const],
        filters: [{ name: '题目图片（PNG / JPG / WebP）', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] }]
      }
      const res = win ? await dialog.showOpenDialog(win, dlgOpts) : await dialog.showOpenDialog(dlgOpts)
      if (res.canceled || !res.filePaths[0]) return null
      return executeStemOcr(
        {
          imagePath: res.filePaths[0],
          subject: opts?.subject,
          format: opts?.format,
          delivery: opts?.delivery ?? 'clipboard'
        },
        false
      )
    }
  )
  ipcMain.on(SPEECH_IPC.draftMode, (e, enabled: boolean) => {
    if (e.sender === getHub()?.webContents) draftWindow = enabled === true ? e.sender : null
  })
  ipcMain.handle(SPEECH_IPC.draftCompose, async (e, text: string) => {
    if (e.sender !== getHub()?.webContents || typeof text !== 'string' || !text.trim() || text.length > 16000)
      throw new Error('草稿需在 1 至 16000 字之间')
    const targets = refineTargets(text.length)
    if (!targets.length) throw new Error('请先在模型设置配置 AI 润色服务，仍可使用本地整理')
    const result = await chatWithFallback(targets,
      '你是口述指令编辑器。只整理转写里的任务，不执行任务、不解题，不对用户说话。输出可以直接交给另一个 AI 的中文指令。按内容组织为目标、背景、具体要求、限制、验收方式，缺失的项省略。保留所有数字、否定、文件名、专名及先后关系。只在明确改口时保留最终说法，歧义保留，禁止自行添加条件或删除未撤销的要求。只输出正文。',
      text, { longText: true, temperature: 0.15, maxTokens: Math.min(8192, text.length * 2 + 400) })
    if (!result.text?.trim()) throw new Error('返回为空，原稿已保留')
    return result.text.trim()
  })
  ipcMain.handle(
    SPEECH_IPC.retransform,
    async (_e, params: { rawText: string; subject?: SubjectMode; format?: FormulaOutputFormat; useAi?: boolean }) => {
      const cfg = getSubjectSpeechConfig()
      const res = await runSubjectSpeechPipeline({
        source: lastSpeechSnapshot?.source ?? 'local_mic',
        rawTranscript: params.rawText,
        focusContext: ctx,
        config: cfg,
        userHotwords: getDb().terms(),
        refineNotes: getRefineNotes(),
        overrideSubject: params.subject ?? cfg.subjectMode,
        overrideFormat: params.format ?? cfg.formulaFormat,
        overrideProcessMode: params.useAi ? 'hybrid_ai' : 'local_rules'
      })
      publishSpeechSnapshot(res.snapshot)
      return res.snapshot
    }
  )
  ipcMain.handle(SPEECH_IPC.confirmPaste, async (_e, text: string) => {
    const clean = String(text ?? '')
    if (!clean) return { ok: false, message: '没有可粘贴的文字' }
    getHub()?.hide()
    await new Promise((r) => setTimeout(r, 120))
    lastPastedTextForUndo = clean
    await pasteText(clean)
    if (lastSpeechSnapshot) publishSpeechSnapshot({ ...lastSpeechSnapshot, finalText: clean, pendingConfirm: false })
    return { ok: true, message: '已粘贴到目标输入框' }
  })
  ipcMain.handle(SPEECH_IPC.rememberCorrection, (_e, rule: Omit<SubjectDictRule, 'id'>) => {
    const cfg = getSubjectSpeechConfig()
    const nextRule: SubjectDictRule = {
      ...rule,
      id: `user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    }
    const filtered = cfg.subjectDictRules.filter(
      (r) => !(r.from.toLowerCase() === nextRule.from.toLowerCase() && r.subjects.join(',') === nextRule.subjects.join(','))
    )
    const next = saveSubjectSpeechConfig({ subjectDictRules: [nextRule, ...filtered] })
    getHub()?.webContents.send(SPEECH_IPC.configChanged, next)
    notifyHub('dictionary')
    return next
  })
  ipcMain.handle(SPEECH_IPC.syncDictToPhone, () => {
    if (!lanServer?.isPhoneConnected) return { ok: false, message: '手机尚未连接，请先连接后再同步词典' }
    const rules = getSubjectSpeechConfig().subjectDictRules
    const ok = lanServer.pushDictRulesToPhone(rules)
    return ok ? { ok: true, message: `已同步 ${rules.length} 条学科纠错规则到手机` } : { ok: false, message: '同步发送失败' }
  })
  ipcMain.handle(SPEECH_IPC.listHotwordCapabilities, () => MODEL_HOTWORD_CAPABILITIES)
  ipcMain.handle(SPEECH_IPC.exportDictJson, async () => {
    const win = getHub()
    const opts = {
      title: '导出个人学科词典（JSON）',
      defaultPath: 'saydra-subject-dictionary.json',
      filters: [{ name: 'JSON 文件', extensions: ['json'] }]
    }
    const res = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
    if (res.canceled || !res.filePath) return { ok: true, message: '' }
    const payload = {
      version: '0.5.0',
      exportedAt: new Date().toISOString(),
      rules: getSubjectSpeechConfig().subjectDictRules
    }
    await writeFile(res.filePath, JSON.stringify(payload, null, 2), 'utf8')
    return { ok: true, message: `已导出 ${payload.rules.length} 条规则` }
  })
  ipcMain.handle(SPEECH_IPC.importDictJson, async () => {
    const win = getHub()
    const opts = {
      title: '导入个人学科词典（JSON）',
      properties: ['openFile' as const],
      filters: [{ name: 'JSON 文件', extensions: ['json'] }]
    }
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    if (res.canceled || !res.filePaths[0]) return { ok: true, message: '' }
    try {
      const rawJson = JSON.parse(await readFile(res.filePaths[0], 'utf8'))
      const list = Array.isArray(rawJson) ? rawJson : Array.isArray(rawJson?.rules) ? rawJson.rules : []
      const valid: SubjectDictRule[] = list
        .filter((x: any) => x && typeof x.from === 'string' && typeof x.to === 'string' && x.from.trim())
        .map((x: any, idx: number) => ({
          id: typeof x.id === 'string' && x.id ? x.id : `imp-${Date.now()}-${idx}`,
          from: String(x.from).trim(),
          to: String(x.to).trim(),
          subjects: Array.isArray(x.subjects) && x.subjects.length ? x.subjects : ['all'],
          caseSensitive: Boolean(x.caseSensitive),
          enabled: x.enabled !== false,
          priority: Number.isFinite(x.priority) ? Number(x.priority) : 10
        }))
      if (!valid.length) return { ok: false, message: 'JSON 中没有找到有效的词典规则' }
      const cfg = getSubjectSpeechConfig()
      const mergedMap = new Map<string, SubjectDictRule>()
      for (const r of cfg.subjectDictRules) mergedMap.set(`${r.from.toLowerCase()}|${r.subjects.join(',')}`, r)
      for (const r of valid) mergedMap.set(`${r.from.toLowerCase()}|${r.subjects.join(',')}`, r)
      const next = saveSubjectSpeechConfig({ subjectDictRules: [...mergedMap.values()] })
      getHub()?.webContents.send(SPEECH_IPC.configChanged, next)
      notifyHub('dictionary')
      return { ok: true, message: `已导入并合并 ${valid.length} 条规则` }
    } catch (err) {
      return { ok: false, message: `导入失败：${err instanceof Error ? err.message : '文件格式无效'}` }
    }
  })
  ipcMain.handle(TRANSFER_IPC.openFile, async (_e, id: string) => {
    const item = lanServer?.getTransferItem(id)
    if (!item?.localPath || !existsSync(item.localPath)) return { ok: false, message: '文件不存在或已移动' }
    const err = await shell.openPath(item.localPath)
    return err ? { ok: false, message: err } : { ok: true, message: '已打开文件' }
  })
  ipcMain.handle(TRANSFER_IPC.revealFile, (_e, id: string) => {
    const item = lanServer?.getTransferItem(id)
    if (!item?.localPath || !existsSync(item.localPath)) return { ok: false, message: '文件不存在或已移动' }
    shell.showItemInFolder(item.localPath)
    return { ok: true, message: '已在文件夹中定位' }
  })
  ipcMain.handle(TRANSFER_IPC.openReceiveDir, async () => {
    const dir = lanServer?.getTransferReceiveDir() ?? (getTransferReceiveDir() || defaultTransferReceiveDir())
    await mkdir(dir, { recursive: true })
    await shell.openPath(dir)
  })
  ipcMain.handle(TRANSFER_IPC.chooseReceiveDir, async () => {
    const win = getHub()
    const currentDir = lanServer?.getTransferReceiveDir() ?? (getTransferReceiveDir() || defaultTransferReceiveDir())
    const opts = {
      title: '选择手机传文件的保存文件夹',
      defaultPath: currentDir,
      properties: ['openDirectory' as const, 'createDirectory' as const]
    }
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    if (res.canceled || !res.filePaths[0]) {
      return { ok: true, canceled: true, state: lanServer?.getTransferState() }
    }
    const picked = resolve(res.filePaths[0])
    try {
      verifyDirWritable(picked)
      setTransferReceiveDir(picked)
      const state = lanServer?.setTransferReceiveDir(picked)
      notifyHub('transfer')
      notifyHub('settings')
      return { ok: true, canceled: false, state }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : '所选目录不可写，请更换其他文件夹' }
    }
  })
  ipcMain.handle(TRANSFER_IPC.resetReceiveDir, () => {
    const defDir = defaultTransferReceiveDir()
    setTransferReceiveDir('')
    const state = lanServer?.setTransferReceiveDir(defDir) ?? null
    notifyHub('transfer')
    notifyHub('settings')
    return state
  })
  ipcMain.handle(TRANSFER_IPC.readImagePreview, async (_e, id: string) => {
    const item = lanServer?.getTransferItem(id)
    if (!item?.localPath || !existsSync(item.localPath)) return item?.previewDataUrl ?? null
    try {
      const img = nativeImage.createFromPath(item.localPath)
      if (img.isEmpty()) return item.previewDataUrl ?? null
      const { width, height } = img.getSize()
      const maxEdge = 1600
      const scale = Math.min(1, maxEdge / Math.max(width || 1, height || 1))
      const resized =
        scale < 1
          ? img.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) })
          : img
      return `data:image/png;base64,${resized.toPNG().toString('base64')}`
    } catch {
      return item.previewDataUrl ?? null
    }
  })
  // 电脑通用麦克风（虚拟音频端点输出）IPC
  ipcMain.handle(LAN_IPC.vmicSetSink, (_e, deviceId: string, label: string) => {
    setVmicSink(deviceId, label)
    virtualMicState = {
      ...virtualMicState,
      sinkDeviceId: deviceId,
      sinkLabel: label,
      error: undefined
    }
    if (virtualMicState.streaming && deviceId) {
      bar?.webContents.send(LAN_IPC.vmicStart, { sinkDeviceId: deviceId, muted: virtualMicState.muted })
    }
    lanServer?.pushHelloState()
    broadcastLanStatus()
    return lanServer?.getStatus() ?? null
  })
  ipcMain.handle(LAN_IPC.vmicSetMuted, (_e, muted: boolean) => {
    const next = Boolean(muted)
    setVmicMuted(next)
    virtualMicState = { ...virtualMicState, muted: next }
    bar?.webContents.send(LAN_IPC.vmicSetMuted, next)
    broadcastLanStatus()
    return lanServer?.getStatus() ?? null
  })
  ipcMain.handle(LAN_IPC.vmicOpenSoundSettings, () => {
    if (process.platform === 'win32') return shell.openExternal('ms-settings:sound')
  })
  ipcMain.on(
    LAN_IPC.vmicStats,
    (_e, stats: { bufferMs: number; underruns: number; overruns: number; error?: string }) => {
      virtualMicState = {
        ...virtualMicState,
        bufferMs: stats.bufferMs ?? 0,
        underruns: stats.underruns ?? 0,
        overruns: stats.overruns ?? 0,
        error: stats.error
      }
      broadcastLanStatus()
    }
  )
  ipcMain.on(LAN_IPC.vmicDevicesReport, (_e, devices: VirtualAudioDeviceInfo[]) => {
    const outputs = devices.filter((d) => d.kind === 'audiooutput')
    const inputs = devices.filter((d) => d.kind === 'audioinput')
    const cableOut = outputs.find((d) => /CABLE Input/i.test(d.label)) ?? outputs.find((d) => d.isVirtualCable)
    const cableIn = inputs.find((d) => /CABLE Output/i.test(d.label)) ?? inputs.find((d) => d.isVirtualCable)

    let sinkId = getVmicSinkDeviceId()
    let sinkLabel = getVmicSinkLabel()
    // 校验已保存的 sink 是否依然存在
    if (sinkId) {
      const matched = outputs.find((d) => d.deviceId === sinkId) ?? outputs.find((d) => d.label && d.label === sinkLabel)
      if (matched) {
        sinkId = matched.deviceId
        sinkLabel = matched.label
      } else {
        sinkId = ''
      }
    }
    // 若尚未选择且已安装 VB-CABLE 等虚拟音频线，自动预选 CABLE Input（绝不修改 Windows 默认播放/录音设备）
    if (!sinkId && cableOut) {
      sinkId = cableOut.deviceId
      sinkLabel = cableOut.label
      setVmicSink(sinkId, sinkLabel)
    }

    virtualMicState = {
      ...virtualMicState,
      sinkDeviceId: sinkId,
      sinkLabel,
      pairedInputLabel: inferPairedVirtualInputLabel(sinkLabel, inputs) || cableIn?.label || '',
      virtualCableDetected: Boolean(cableOut || cableIn),
      muted: getVmicMuted()
    }
    lanServer?.pushHelloState()
    broadcastLanStatus()
  })
  ipcMain.handle(IPC.testConnection, async (_e, apiKey?: string) => {
    try {
      await checkKey(apiKey?.trim() || getApiKey())
      return { ok: true, message: '连接成功，可以开始使用了' }
    } catch (err) {
      return { ok: false, message: err instanceof ApiError ? err.message : String(err) }
    }
  })
  ipcMain.handle(IPC.testBailian, async (_e, apiKey?: string, model?: BailianAsrModel) => {
    const key = apiKey?.trim() || getBailianKey()
    if (!key) return { ok: false, message: '请填写阿里云百炼 API key' }
    const targetModel = model ?? getBailianModel()
    try {
      const timing = await checkBailianKey(key, targetModel)
      return {
        ok: true,
        message: `连接成功（${targetModel}）· 握手 ${timing.connectMs} ms · 响应 ${timing.recognizeMs} ms`,
        connectMs: timing.connectMs,
        recognizeMs: timing.recognizeMs
      }
    } catch (err) {
      return { ok: false, message: err instanceof ApiError ? err.message : String(err) }
    }
  })
  ipcMain.handle(IPC.testBailianRecognize, async (_e, pcm: Float32Array, apiKey?: string, model?: BailianAsrModel) => {
    const key = apiKey?.trim() || getBailianKey()
    if (!key) return { ok: false, message: '请先填写阿里云百炼 API key' }
    if (!pcm || !pcm.length) return { ok: false, message: '测试音频为空，请先录制或上传有效语音' }
    const targetModel = model ?? getBailianModel()
    try {
      const res = await testBailianRecognition(key, targetModel, pcm, {
        vocabularyId: getCachedBailianVocabularyId(key, targetModel),
        corpusTerms: isQwenRealtimeModel(targetModel) ? bailianCorpusTermsForCurrentSubject() : undefined
      })
      saveAsrUsageStats(
        recordAsrUsage({
          model: targetModel,
          audioMs: res.audioMs,
          connectMs: res.connectMs,
          recognizeMs: res.recognizeMs
        })
      )
      return {
        ok: true,
        message: `实测成功 · 连接 ${res.connectMs} ms · 识别 ${res.recognizeMs} ms`,
        connectMs: res.connectMs,
        recognizeMs: res.recognizeMs,
        transcript: res.transcript || '（未检测到人声或结果为空）'
      }
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : String(err)
      saveAsrUsageStats(recordAsrUsage({ model: targetModel, audioMs: 0, error: msg }))
      return { ok: false, message: msg }
    }
  })
  ipcMain.handle(IPC.listBailianModels, () => BAILIAN_MODEL_CATALOG)
  ipcMain.handle(IPC.getAsrUsageStats, () => getAsrUsageStats())
  ipcMain.handle(IPC.resetAsrUsageStats, () => {
    const fresh = resetAsrUsageStats()
    saveAsrUsageStats(fresh)
    return fresh
  })
  ipcMain.handle(IPC.testSiliconflow, async (_e, apiKey?: string) => {
    try {
      await checkSiliconflowKey(apiKey?.trim() || getSiliconflowKey())
      return { ok: true, message: '连接成功，可以开始使用了' }
    } catch (err) {
      return { ok: false, message: err instanceof ApiError ? err.message : String(err) }
    }
  })
  ipcMain.handle(IPC.testCustom, async (_e, baseUrl: string, apiKey?: string, serviceId?: string) => {
    const ep = customEndpoint(baseUrl.trim() || undefined, apiKey?.trim() || undefined, serviceId)
    if (!ep) return { ok: false, message: '请填写服务地址和 API key' }
    try {
      const models = await listModels(ep)
      if (!models) return { ok: true, message: '连接成功。这个服务不提供模型列表，请手动填写模型名', models: [] }
      return { ok: true, message: `连接成功，共 ${models.length} 个模型`, models }
    } catch (err) {
      return { ok: false, message: err instanceof ApiError ? err.message : String(err) }
    }
  })
  ipcMain.handle(IPC.tryRefine, async (_e, provider: RefineProvider, serviceId?: string): Promise<TryRefineResult> => {
    const target = refineTarget(provider, TRY_REFINE_SAMPLE.length, serviceId)
    if (!target) return { ok: false, message: provider === 'custom' ? '先填好服务地址、API key 和模型' : '先填好 Groq API key' }
    const t0 = performance.now()
    try {
      const res = await chatWithFallback([target], buildRefineSystemPrompt(null, '', null, null, getRefineNotes()), TRY_REFINE_SAMPLE, { timeoutMs: 30_000 })
      return { ok: true, message: `${target.model} · ${((performance.now() - t0) / 1000).toFixed(1)} 秒`, output: res.text }
    } catch (err) {
      if (!(err instanceof ApiError)) throw err
      // A wrong model name comes back as a 400/404 with the service's own JSON; say it plainly.
      if ((err.status === 400 || err.status === 404) && /model/i.test(err.message))
        return { ok: false, message: `这个服务没有模型「${target.model}」，换一个试试` }
      return { ok: false, message: err.message }
    }
  })
  // Only web links: the page must not be able to launch local files or other protocols.
  ipcMain.handle(IPC.openExternal, (_e, url: string) => {
    if (/^https:\/\//.test(url)) return shell.openExternal(url)
  })
  registerHubIpc({
    retry: retryFromHistory,
    capture,
    onDictionaryChanged: triggerBailianVocabSync,
    getDataDirMeta: () => ({
      defaultDataDir: DEFAULT_USER_DATA_DIR,
      isPortable: IS_PORTABLE_MODE,
      isCustomDataDir: IS_CUSTOM_DATA_DIR
    })
  })
  ipcMain.handle(HUB.chooseDataDir, async () => {
    if (IS_PORTABLE_MODE) {
      return { ok: false, message: '当前为绿色便携模式，数据固定保存在程序同级 data 目录中（移动整个便携文件夹即可更改位置）。' }
    }
    const currentDir = app.getPath('userData')
    const win = getHub()
    const opts = {
      title: '选择新的本地数据目录（将自动拷贝现有设置、词典、配对与历史记录并重启生效）',
      defaultPath: currentDir,
      properties: ['openDirectory' as const, 'createDirectory' as const]
    }
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    if (res.canceled || !res.filePaths[0]) return { ok: true, canceled: true, message: '' }
    const picked = resolve(res.filePaths[0])
    if (isNestedPath(currentDir, picked)) {
      return { ok: false, message: '新目录不能与当前数据目录相同或互相包含，请选择一个独立文件夹。' }
    }
    try {
      verifyDirWritable(picked)
      migrateUserDataSafe(currentDir, picked)
      mkdirSync(dirname(DATA_DIR_POINTER_FILE), { recursive: true })
      writeFileSync(DATA_DIR_POINTER_FILE, JSON.stringify({ dataDir: picked, updatedAt: Date.now() }, null, 2), 'utf8')
      setTimeout(() => {
        app.relaunch()
        app.exit(0)
      }, 350)
      return { ok: true, canceled: false, dataDir: picked, message: `已迁移数据至 ${picked}，正在自动重启生效…` }
    } catch (err) {
      return { ok: false, message: `更改数据位置失败：${err instanceof Error ? err.message : String(err)}` }
    }
  })
  ipcMain.handle(HUB.resetDataDir, async () => {
    if (IS_PORTABLE_MODE) {
      return { ok: false, message: '绿色便携模式无需重置数据位置。' }
    }
    const currentDir = app.getPath('userData')
    const target = resolve(DEFAULT_USER_DATA_DIR)
    try {
      if (!isNestedPath(currentDir, target)) {
        verifyDirWritable(target)
        migrateUserDataSafe(currentDir, target)
      }
      if (existsSync(DATA_DIR_POINTER_FILE)) unlinkSync(DATA_DIR_POINTER_FILE)
      setTimeout(() => {
        app.relaunch()
        app.exit(0)
      }, 350)
      return { ok: true, dataDir: target, message: `已恢复默认数据位置（${target}），正在自动重启生效…` }
    } catch (err) {
      return { ok: false, message: `恢复默认数据位置失败：${err instanceof Error ? err.message : String(err)}` }
    }
  })
  ipcMain.handle(HUB.captureShortcutEntry, (_e, entryId?: string) => capture.startForEntry(entryId))
  ipcMain.handle(HUB.getShortcutConfigV2, () => getShortcutConfigV2())
  ipcMain.handle(HUB.saveShortcutConfigV2, (_e, cfg: ShortcutConfigV2) => {
    const saved = saveShortcutConfigV2(cfg)
    syncMouseHookEnabled(saved.mouseHookEnabled)
    refreshTray()
    notifyHub('settings')
    return saved
  })
  ipcMain.handle(HUB.applyShortcutPreset, (_e, preset: 'recommended_mouse_alt' | 'default_keyboard') => {
    const cur = getShortcutConfigV2()
    const entries: ShortcutEntry[] =
      preset === 'recommended_mouse_alt'
        ? buildRecommendedMouseAltPreset(cur.defaultLongPressMs)
        : buildDefaultEntriesFromLegacy(DEFAULT_BINDINGS, cur.defaultLongPressMs)
    const saved = saveShortcutConfigV2({ ...cur, entries, mouseHookEnabled: true })
    syncMouseHookEnabled(true)
    refreshTray()
    notifyHub('settings')
    return saved
  })
  ipcMain.handle(HUB.getShortcutDiagnostics, (): ShortcutDiagnostics => {
    const cfg = getShortcutConfigV2()
    const kb = getKeyboardHookStatus()
    const ms = getMouseHookStatus()
    const lanSt = lanServer?.getStatus()
    return {
      keyboardHookActive: isMac ? Boolean(stopKeyHook) : kb.active,
      keyboardHookInstalls: kb.installs,
      keyboardHookError: kb.lastError,
      mouseHookActive: ms.active,
      mouseHookInstalls: ms.installs,
      mouseHookError: ms.lastError,
      lastTriggerAt,
      lastTriggerLabel,
      lastTriggerAction,
      recordingState: currentRecordingLifecycleState(),
      phoneConnected: Boolean(lanServer?.isPhoneConnected),
      phoneDeviceName: lanSt?.connectedDevice?.name ?? null,
      lastFailureReason: remoteFsm.lastFailureReason ?? lastShortcutFailure,
      activeFrontApp: cachedFrontAppName,
      bindingsSummary: cfg.entries.map((e) => ({
        id: e.id,
        action: e.action,
        label: shortcutLabel(e.keys),
        triggerMode: e.triggerMode,
        enabled: e.enabled,
        interceptOriginal: e.interceptOriginal
      }))
    }
  })
  ipcMain.handle(HUB.reinitInputHooks, () => {
    keys.forceReset()
    if (!isMac) {
      const kbOk = reinstallKeyboardHook() || installKeyHook(true)
      const wantMouse = getShortcutConfigV2().mouseHookEnabled
      const msOk = wantMouse ? (reinstallMouseHook() || installMouseHook(true)) : true
      return { ok: kbOk && msOk, message: kbOk && msOk ? '键盘与鼠标全局钩子已重新初始化' : '部分钩子重建失败，请检查权限或重试' }
    }
    return { ok: Boolean(stopKeyHook), message: stopKeyHook ? '快捷键监听正常' : '请检查辅助功能权限' }
  })
  ipcMain.on(HUB.setMouseTestMode, (_e, enabled: boolean) => {
    mouseTestMode = Boolean(enabled)
  })
  ipcMain.handle(HUB.updateState, () => getUpdateState())
  ipcMain.handle(HUB.updateCheck, () => checkForUpdates())
  ipcMain.handle(HUB.updateInstall, () => installUpdate())
  ipcMain.on(HUB.listening, (event, action) => {
    const hub = getHub()
    if (!hub || event.sender !== hub.webContents) return
    if (action === 'study') openStudy()
    if (action === 'daily' && process.platform === 'win32') {
      Menu.buildFromTemplate(dailyMenu()).popup({ window: hub })
    }
  })
  ipcMain.on(HUB.dimTitleBar, (_e, dim: boolean) => dimHubTitleBar(dim))
  ipcMain.handle(HUB.permissions, () => (isMac ? macPermissions(usesFn(), Boolean(stopKeyHook)) : null))
  ipcMain.handle(HUB.grantPermission, (_e, kind: MacPermission) => isMac && grantMacPermission(kind))
  ipcMain.handle(HUB.relaunch, () => {
    app.relaunch()
    app.quit()
  })
}

const usesFn = () => Object.values(getShortcuts()).some((keys) => keys.includes(VK.Fn))

// ---------- global key hook ----------

let stopKeyHook: (() => void) | null = null
let stopMouseHook: (() => void) | null = null
let escClosedCard = false
let userKeySeq = 0

function onKey(vk: number, down: boolean): boolean {
  if (down) {
    userKeySeq++
    noteKey()
  }
  if (mouseTestMode && isMouseKey(vk)) {
    getHub()?.webContents.send(HUB.mouseTestEvent, { vk, name: keyName(vk), down, at: Date.now() })
    return true
  }
  if (capture.active) return capture.key(vk, down)
  if (vk === VK.Escape && keys.phase === 'idle') {
    if (down && isCardVisible()) {
      closeAnswerCard()
      return (escClosedCard = true)
    }
    if (!down && escClosedCard) {
      escClosedCard = false
      return true
    }
  }
  return keys.key(vk, down)
}

function installKeyHook(logFailure = true): boolean {
  try {
    stopKeyHook?.()
    stopKeyHook = platform.startKeyboardHook(onKey)
    return true
  } catch (err) {
    if (logFailure) console.error('keyboard hook failed', err)
    return false
  }
}

function installMouseHook(logFailure = true): boolean {
  if (!platform.startMouseHook) return true
  try {
    stopMouseHook?.()
    stopMouseHook = platform.startMouseHook(onKey)
    return true
  } catch (err) {
    if (logFailure) console.error('mouse hook failed', err)
    return false
  }
}

function syncMouseHookEnabled(enabled: boolean): void {
  if (enabled) {
    if (!stopMouseHook) installMouseHook(true)
  } else {
    stopMouseHook?.()
    stopMouseHook = null
  }
}

const NO_ACCESS_ALERT = {
  id: 'permission',
  title: '需要辅助功能权限',
  description: '没有这项权限，快捷键和自动粘贴都用不了。',
  actions: [{ label: '去授权', action: 'open-permissions' as const, primary: true }]
}
const HOOK_STUCK_ALERT = {
  id: 'permission',
  title: '快捷键还没生效',
  description: '辅助功能已开启，还差一步：开启「输入监控」，或重新启动 Saydra。',
  actions: [{ label: '去处理', action: 'open-permissions' as const, primary: true }]
}
const HOOK_STUCK_AFTER = 3 // failed installs (2 s apart) with the permission on

// macOS: the hook needs the Accessibility permission. Install it as soon as that is
// granted, and if it is taken away later (an update can do that) or still won't
// install, say so on the bar instead of the shortcut silently doing nothing.
function watchMacAccess(): void {
  let shown: object | null = null
  let failures = 0
  const warn = (alert: typeof NO_ACCESS_ALERT) => {
    if (shown !== alert) showAlert(alert)
    shown = alert
  }
  const check = () => {
    if (!systemPreferences.isTrustedAccessibilityClient(false)) {
      stopKeyHook?.()
      stopKeyHook = null
      failures = 0
      return warn(NO_ACCESS_ALERT)
    }
    if (stopKeyHook) return
    if (installKeyHook(failures === 0)) {
      failures = 0
      shown = null
      bar.webContents.send(IPC.clearAlert, NO_ACCESS_ALERT.id)
      notifyHub('settings')
    } else if (++failures >= HOOK_STUCK_AFTER) warn(HOOK_STUCK_ALERT)
  }
  // Starts once the bar can show the card.
  bar.webContents.once('did-finish-load', () => {
    check()
    setInterval(check, 2000)
  })
}

function setUpMacApp(): void {
  app.dock?.hide() // a menu-bar tool (the packaged app also sets LSUIElement)
  // No visible menu bar of our own, but ⌘C / ⌘V / ⌘A in the hub's fields come from these items.
  Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }]))
}

// The bar says so once per run when an update is ready; the hub and the tray always show it.
// Not the moment the download finishes, which can be in the middle of anything, but just
// after the next dictation, when the user is looking at the bar anyway. It goes away by
// itself: the update installs on quit even if nobody clicks.
let updateAnnounced = ''
const UPDATE_NOTICE_DELAY_MS = 2500
const UPDATE_NOTICE_MS = 12_000
function onUpdateState(s: UpdateState): void {
  getHub()?.webContents.send(HUB.updateChanged, s)
  refreshTray()
  if (s.kind === 'installing')
    return showAlert({ id: 'update', title: `正在更新到 Saydra ${s.version}`, description: '安装完会自动重新打开，请稍等片刻。' })
  if (s.kind === 'ready' && UPDATE_SHOTS) announceUpdate()
}

function announceUpdateSoon(): void {
  const s = getUpdateState()
  if (s.kind === 'ready' && updateAnnounced !== s.version) setTimeout(announceUpdate, UPDATE_NOTICE_DELAY_MS)
}

function announceUpdate(): void {
  const s = getUpdateState()
  if (s.kind !== 'ready' || updateAnnounced === s.version) return
  updateAnnounced = s.version
  showAlert({
    id: 'update',
    title: `Saydra ${s.version} 已准备好`,
    description: '重启一下就能用上新版本，设置和历史都会保留。',
    actions: [
      { label: '更新了什么', action: 'show-update' },
      { label: '重启更新', action: 'install-update', primary: true }
    ],
    autoHideMs: UPDATE_NOTICE_MS
  })
  if (UPDATE_SHOTS) void shootUpdate(UPDATE_SHOTS, 'update')
}

// First start of a new version, updated in the app or installed over an older one: say
// so once, with the way to see what changed. Versions before 0.2.8 didn't record the
// last run, so an empty record with dictations in the history also counts as an update.
function announceUpdated(): void {
  const version = app.getVersion()
  const last = getLastRunVersion()
  setLastRunVersion(version)
  if (last === version || (!last && getDb().stats().totalWords === 0)) return
  const notes = bundledNotes(version)
  // The bar page subscribes to alerts a moment after it loads.
  bar.webContents.once('did-finish-load', () =>
    setTimeout(
      () =>
        showAlert({
          id: 'updated',
          title: `已更新到 Saydra ${version}`,
          actions: notes.length ? [{ label: '更新了什么', action: 'show-update' }] : undefined,
          autoHideMs: 8000
        }),
      1500
    )
  )
  if (UPDATE_SHOTS) setTimeout(() => void shootUpdate(UPDATE_SHOTS, 'updated'), 3000)
}

async function shootUpdate(dir: string, name: string): Promise<void> {
  const barShot = await bar.webContents.capturePage()
  openHub('about')
  await new Promise((r) => setTimeout(r, 2000))
  const hub = getHub()
  if (hub) await writeFile(join(dir, `${name}-about.png`), (await hub.webContents.capturePage()).toPNG())
  await writeFile(join(dir, `${name}-bar.png`), barShot.toPNG())
  app.exit(0)
}

function dailyMenu(): Electron.MenuItemConstructorOptions[] {
  return [
        { label: '关闭', type:'radio', checked:dailyMode==='off', click:()=>{dailyMode='off';refreshTray()} },
        { label: '仅前台', type:'radio', checked:dailyMode==='foreground', click:()=>{dailyMode='foreground';refreshTray()} },
        { label: '纯后台播放 / 暂停（实验性）', type:'radio', checked:dailyMode==='background', click:()=>{dailyMode='background';refreshTray()} },
        { label: '临时切窗遥控（操作后切回）', type:'radio', checked:dailyMode==='assist', click:()=>{dailyMode='assist';refreshTray()} }
      ]
}

function refreshTray(): void {
  const update = getUpdateState()
  const key = shortcutLabel(getShortcuts().dictate)
  tray.setToolTip(`Saydra Link：手机麦克风与语音输入（快捷键 ${key}）`)
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '英语精听', click: openStudy },
      { label: '每日英语听力遥控', visible: process.platform==='win32', submenu: dailyMenu() },
      { label: '打开 Saydra Link 主页', click: () => openHub('home') },
      { label: '拍题 / 截图识公式', click: () => openHub('ocr') },
      { label: '万能剪贴板', click: () => openHub('clipboard') },
      { label: '显示历史记录', click: () => openHub('history') },
      { label: '将词汇添加到词典', click: () => openHub('dictionary') },
      { type: 'separator' },
      { label: '设置与手机互联...', click: () => openHub('settings') },
      update.kind === 'ready'
        ? { label: `重启以更新到 ${update.version}`, click: () => installUpdate() }
        : { label: `版本 ${app.getVersion()}`, enabled: false },
      { type: 'separator' },
      { label: '退出 Saydra Link', role: 'quit' }
    ])
  )
}


type DailyMode='off'|'foreground'|'background'|'assist'
let dailyMode:DailyMode='off'
let dailyPending=false
const dailyErrors:Record<string,string>={
  closed:'请先启动每日英语听力',
  noWindow:'请先打开每日英语听力主窗口',
  typing:'请松开按键，停止输入半秒后再试',
  focus:'无法切换到每日英语听力，已停止操作',
  restore:'未能切回原窗口，请核对播放状态后手动切回',
  noSession:'请在每日英语听力中先播放一次，建立 Windows 媒体会话',
  ambiguous:'检测到多个每日英语听力会话，请只保留一个播放器',
  busy:'播放器暂时无法播放或暂停，请等加载完成',
  unsupported:'纯后台模式不支持此操作，请在电脑托盘选择临时切窗遥控或仅前台',
  rejected:'每日英语听力未接受指令，请检查播放状态',
  unconfirmed:'未确认播放状态变化，请检查播放器或选择临时切窗遥控',
  mediaError:'无法确认 Windows 媒体会话，请检查播放器状态'
}
async function dailyCommand(action:string):Promise<string>{
  if(dailyMode==='off' || process.platform!=='win32')return '请在电脑托盘启用每日英语听力遥控'
  if(dailyPending)return '正在处理上一条指令'
  dailyPending=true
  try {
    const mode=dailyMode
    const background=mode==='background'
    const command=background?'dailyBackground':mode==='assist'?'dailyAssist':'daily'
    const send=async(key:string)=>{
      if(dailyMode!==mode)return '遥控模式已更改'
      const result=await helperCall(command,{action:key},mode==='foreground'?1500:3000)
      if(!result)return '遥控超时或不可用，请核对播放器状态'
      if(result.accepted)return ''
      return mode!=='foreground' ? dailyErrors[result.reason]??dailyErrors.mediaError : '请切到每日英语听力主窗口并松开修饰键'
    }
    const single=action.startsWith('single.')
    const target=single?action.slice(7):action
    if(!isMode(target))return await send(action)
    if(background)return dailyErrors.unsupported
    const read=async()=>{
      try{
        const raw=await readFile(join(app.getPath('appData'),'ting_en','config.json'),'utf8')
        const prefs=JSON.parse(raw.replace(/^\uFEFF/,''))
        if(!prefs || typeof prefs!=='object' || Array.isArray(prefs) || !('originMode' in prefs || 'transMode' in prefs || 'jingtingTransMode' in prefs))return
        // This player version omits default values in config.json.
        const transMode=prefs.transMode===undefined?'normal':prefs.transMode
        return dailyState({
          originMode:prefs.originMode===undefined?'origin_normal':prefs.originMode,
          transMode,
          jingtingTransMode:prefs.jingtingTransMode===undefined?transMode:prefs.jingtingTransMode
        },single)
      }catch{return undefined}
    }
    let sent=false
    return await syncDailyCaptions(target,read,async key=>{
      // Wait for our own previous key release to pass the input-idle guard.
      if(sent && mode==='assist')await new Promise(resolve=>setTimeout(resolve,380))
      sent=true
      return send(key)
    })
  } finally { dailyPending=false }
}
let studyWindow: BrowserWindow | null = null
let studyMic: string | null = null
let importing:AbortController|undefined
let english:ReturnType<typeof loadSenseVoice>|undefined
ipcMain.handle('study:recognize',async(event,pcm:Float32Array)=>{
  if(event.sender!==studyWindow?.webContents||!(pcm instanceof Float32Array)||pcm.length>16000*14)throw Error('Invalid clip')
  english??=loadSenseVoice(modelsRoot(),2,'en').catch(e=>{english=undefined;throw e})
  return (await english).transcribe(pcm,16000)
})
ipcMain.on('study:cancel',event=>{if(event.sender===studyWindow?.webContents)importing?.abort()})
ipcMain.handle('study:helper', async event => {
  if (event.sender !== studyWindow?.webContents || process.platform !== 'win32') return '仅支持 Windows'
  const shortcut = join(app.getPath('desktop'), '精听下载助手.lnk')
  if (!existsSync(shortcut)) return '未找到桌面快捷方式「精听下载助手」'
  return shell.openPath(shortcut)
})
ipcMain.handle('study:import',async(event,input:string)=>{
 if(event.sender!==studyWindow?.webContents||typeof input!=='string'||input.length>2048||process.platform!=='win32')return {error:'请使用 Windows 版精听'}
 if(importing)return {error:'正在导入上一份视频'}
 const controller=importing=new AbortController()
 const timer=setTimeout(()=>controller.abort(),300000)
 try{
  return await importVideo(input,controller.signal,s=>{if(!event.sender.isDestroyed())event.sender.send('study:progress',s)})
 }catch{return {error:controller.signal.aborted?'已取消或超时':'导入失败，请检查网络或改用本地文件'}}
 finally{clearTimeout(timer);importing=undefined}
})
ipcMain.handle('study:tap',(event, enabled: boolean)=>{
  if (!studyWindow || studyWindow.isDestroyed() || event.sender!==studyWindow.webContents) return false
  studyMic = enabled===true && virtualMicState.streaming ? activeSystemMicSessionId : null
  return !!studyMic
})
function openStudy(): void {
  if (studyWindow && !studyWindow.isDestroyed()) { studyWindow.show(); studyWindow.focus(); return }
  const win = new BrowserWindow({width:940,height:780,minWidth:550,minHeight:510,
    webPreferences:{preload:join(import.meta.dirname,'../preload/study.cjs'),sandbox:true,nodeIntegration:false,contextIsolation:true,backgroundThrottling:false}})
  studyWindow = win
  win.on('closed',()=>{ if (studyWindow === win) { importing?.abort();english=undefined;studyMic=null; studyWindow = null } })
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}))
  win.webContents.on('will-navigate',e=>e.preventDefault())
  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL+'/study.html')
  else void win.loadFile(join(import.meta.dirname,'../renderer/study.html'))
}
type ListeningState=Record<string,string>
const readingRequests=new Map<string,(s:ListeningState)=>void>()
ipcMain.on('study:response',(event,id:string,state:ListeningState)=>{
  if(event.sender===studyWindow?.webContents)readingRequests.get(id)?.(state)
})
async function queryListening(source:string,peek:string,check:boolean):Promise<ListeningState>{
  if(source==='study'){
    const win=studyWindow
    if(!win || win.isDestroyed() || win.webContents.isLoading())return {status:'在电脑托盘打开英语精听并选择材料'}
    if(readingRequests.size>=3)return {status:'正在同步…'}
    return new Promise(resolve=>{
      const id=randomUUID()
      const timeout=setTimeout(()=>{readingRequests.delete(id);resolve({status:'等待播放器响应'})},700)
      readingRequests.set(id,state=>{clearTimeout(timeout);readingRequests.delete(id);resolve(state)})
      win.webContents.send('study:query',id,peek,check)
    })
  }
  const mode=dailyMode
  const status={off:'请在电脑托盘开启每日英语听力遥控',foreground:'仅前台',background:'纯后台 · 恢复播放可能失败',assist:'临时切窗 · 请先停止打字半秒'}[mode]
  if(mode==='off')return {mode,status}
  const result=await helperCall('dailyStatus',{},800)
  if(!result?.running || dailyMode!==mode)return {mode,status,note:'未检测到播放器，请打开每日英语听力'}
  const playing=result.state==='Playing'?'1':result.state==='Paused'?'0':''
  const state={mode,status,playing,summary:playing==='1'?'播放中':playing==='0'?'已暂停':'播放状态未知',modeCaption:''}
  try{
    const prefs=JSON.parse(await readFile(join(app.getPath('appData'),'ting_en','config.json'),'utf8'))
    state.modeCaption=dailyState(prefs,source==='single')??''
  }catch{}
  return state
}
function controlStudy(action:string): string | Promise<string> {
  if(action.startsWith('daily.')) return dailyCommand(action.slice(6))
  if(action==='echo' && !activeSystemMicSessionId) return '请先开启 iPad 通用麦'
  const win = studyWindow
  if (!win || win.isDestroyed() || win.webContents.isLoading()) return '先在电脑托盘打开英语精听并选择材料'
  win.webContents.send('study:action',action)
  return ''
}
function createTray(): void {
  // macOS: a black glyph the menu bar tints for light and dark (the @2x file is picked up too).
  const file = isMac ? 'trayTemplate.png' : 'tray.png'
  const iconPath = app.isPackaged ? join(process.resourcesPath, file) : join(import.meta.dirname, '../../resources', file)
  tray = new Tray(nativeImage.createFromPath(iconPath))
  refreshTray()
  tray.on('click', () => openHub())
}

// Screenshots of the alert cards (see ALERT_SHOTS): one with an action, one with a
// description, and the action card again after part of its countdown has run.
async function runAlertShots(dir: string): Promise<void> {
  await new Promise<void>((r) => bar.webContents.once('did-finish-load', () => r()))
  await mkdir(dir, { recursive: true })
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const shoot = async (name: string) => {
    const timer = await bar.webContents.executeJavaScript(
      `[...document.querySelectorAll('.alert-timer')].map((el) => getComputedStyle(el).transform).join(' | ')`
    )
    console.log(`  ${name}: timer ${timer || 'none'}`)
    await writeFile(join(dir, `${name}.png`), (await bar.webContents.capturePage()).toPNG())
  }
  await wait(800)
  // 复制最后的转录: one quoted line, 复制 → 已复制 → closes, text on the clipboard
  const said = '明天下午四点在望京开会，记得把上周的用户访谈数据和报价单都带上，顺便通知一下张总。'
  pasteMissedAlert(said)
  await wait(500)
  await shoot('alert-copy-last')
  await bar.webContents.executeJavaScript(`document.querySelector('.btn.small').click()`)
  await wait(150)
  await shoot('alert-copy-last-done')
  await wait(600)
  const open = await bar.webContents.executeJavaScript(`document.querySelectorAll('.alert').length`)
  console.log(`  copy-last: clipboard ${(await clipboard.readText()) === said ? 'has the text' : 'WRONG'}, cards open after click ${open}`)
  onLearned({ words: [process.env.REA_ALERT_LEARNED_WORD || 'GPT'], heard: [] }) // the word is settable for promo shots
  await wait(500)
  await shoot('alert-learned')
  await wait(3000)
  await shoot('alert-learned-later')
  onLearned({ words: [], heard: [{ term: 'git', form: 'get' }] }) // a word already in the dictionary learns a form
  await wait(500)
  await shoot('alert-learned-heard')
  noLanguageAlert()
  await wait(500)
  await shoot('alert-two')
  // hovering holds the cards past their timeout; leaving restarts the countdown
  const hover = (type: string) =>
    bar.webContents.executeJavaScript(`document.querySelector('.alerts').dispatchEvent(new MouseEvent('${type}'))`)
  await hover('mouseenter')
  await wait(7000)
  await shoot('alert-hover-held')
  await hover('mouseleave')
  await wait(300)
  await shoot('alert-after-leave')
  await wait(6500)
  const left = await bar.webContents.executeJavaScript(`document.querySelectorAll('.alert').length`)
  console.log(`  alerts left 6.5s after leaving: ${left}`)
  // No forwarded mouse moves at all (as when Windows has dropped the mouse hook): the
  // bar must still take clicks once the pointer is on a card. Moves the bar under the
  // pointer instead of moving the pointer.
  showAlert({ id: 'update', title: 'Saydra 9.9.9 已准备好', actions: [{ label: '重启更新', action: 'pill-click', primary: true }] })
  await wait(800)
  setBarInteractive(bar, true)
  bar.setIgnoreMouseEvents(true) // forwarding off, so its hook is gone
  setBarInteractive(bar, false)
  bar.setIgnoreMouseEvents(true)
  const btn = await bar.webContents.executeJavaScript(
    `(() => { const r = document.querySelector('.alert .btn.primary').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2] })()`
  )
  // Follows the pointer, in case the person at the computer is moving it.
  const barUnderPointer = async (done: () => boolean) => {
    for (let i = 0; i < 20 && !done(); i++) {
      const cursor = screen.getCursorScreenPoint()
      bar.setPosition(Math.round(cursor.x - btn[0]), Math.round(cursor.y - btn[1]))
      await wait(50)
    }
  }
  const takesBefore = barTakesClicks()
  await barUnderPointer(barTakesClicks)
  console.log(`  pointer on a card without forwarded moves: takes clicks ${takesBefore} -> ${barTakesClicks()}`)
  // The window lets clicks through while our flag says it takes them: then nothing
  // forwards moves and only reading the window's real state sets it right.
  const passesThrough = () => platform.clicksPassThrough(bar.getNativeWindowHandle())
  bar.setPosition(0, 0)
  setBarInteractive(bar, true)
  bar.setIgnoreMouseEvents(true)
  const throughBefore = passesThrough()
  await barUnderPointer(() => passesThrough() === false)
  console.log(`  pointer on a card, bar out of sync with its flag: lets clicks through ${throughBefore} -> ${passesThrough()}`)
  app.exit(0)
}

// Self-test of auto-learn and the system helper (see LEARN_TEST).
async function runLearnTest(): Promise<void> {
  const pasted = '我叫新和，这周四和 cloud code 团队开会。'
  const baseline = `会议记录：${pasted}`
  const current = baseline.replace('新和', '辛禾').replace('cloud code', 'Claude Code').replace('开会', '碰个头')
  let t = performance.now()
  const { words, heard } = await learnFrom(pasted, baseline, current)
  const learnMs = performance.now() - t
  t = performance.now()
  const info = await focusInfo(40)
  const forms = getDb().replacements()
  const ok =
    words.includes('辛禾') &&
    words.includes('Claude Code') &&
    !words.includes('碰个头') &&
    forms.some((r) => r.from === '新和' && r.to === '辛禾') &&
    forms.some((r) => r.from === 'cloud code' && r.to === 'Claude Code')
  console.log(`LEARN TEST ${ok ? 'OK' : 'FAIL'}
  learned: ${JSON.stringify(words)}, heard ${heard.map((h) => `${h.form}→${h.term}`).join('、') || 'none'} in ${Math.round(learnMs)}ms
  dictionary auto: ${JSON.stringify(getDb().listWords('', 'auto').map((w) => w.term))}
  常被识别成: ${forms.map((r) => `${r.from}→${r.to}`).join('、') || 'none'}
  helper: ${info ? `focus ${info.type} pid ${info.pid}, before ${JSON.stringify(info.before?.slice(-20) ?? null)}` : 'no readable focus'} (${Math.round(performance.now() - t)}ms)
  speakers muted: ${await isMuted()}`)
  app.exit(ok ? 0 : 1)
}

// Auto-learn on a real box: scripts/track-test-form.ps1 shows the pasted text in a
// window of its own, fixes a word, then clears the box like sending a chat message
// (case 1) or just leaves the fix there (case 2, judged after the pause).
async function runTrackTest(): Promise<void> {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const learned: Learned[] = []
  const logged: string[] = []
  initAutoLearn({ onLearned: (r) => learned.push(r), log: (line) => logged.push(line) })
  const form = join(app.getAppPath(), 'scripts', 'track-test-form.ps1')
  const run = async (pasted: string, from: string, to: string, clearAfterMs: number) => {
    learned.length = logged.length = 0
    const text = `会议记录：${pasted}`
    const args = ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', form, '-Text', text, '-Fixed', text.replace(from, to)]
    const ps = spawn('powershell.exe', [...args, '-ClearAfterMs', String(clearAfterMs), '-CloseAfterMs', '16000'])
    const steps: string[] = []
    ps.stdout.on('data', (d: Buffer) => steps.push(...d.toString().trim().split(/\s+/)))
    // Windows may keep another window in front at first; the form keeps asking.
    for (let i = 0; i < 50 && !(await focusInfo())?.text?.includes(pasted); i++) await wait(100)
    const t = performance.now()
    void trackPaste(pasted)
    for (let i = 0; i < 200 && !logged.some((l) => l.includes(' end=') || l.includes(' skip=')); i++) await wait(100)
    ps.kill()
    const words = learned.flatMap((r) => r.words)
    return { ok: words.includes(to), words, steps, log: logged.join(' | '), ms: Math.round(performance.now() - t) }
  }
  const sent = await run('我叫新和，这周四和团队开会。', '新和', '辛禾', 5500)
  const idle = await run('明天和 cloud code 团队对一下进度。', 'cloud code', 'Claude Code', 0)
  const ok = sent.ok && sent.log.includes('end=sent learned') && idle.ok
  console.log(`TRACK TEST ${ok ? 'OK' : 'FAIL'}
  fixed then cleared: ${JSON.stringify(sent.words)} [${sent.steps.join(' ')}] ${sent.log}
  fixed and left:     ${JSON.stringify(idle.words)} [${idle.steps.join(' ')}] ${idle.log}`)
  app.exit(ok ? 0 : 1)
}

// ---------- 局域网手机互联服务（模式一：手机麦克风 + 模式二：传文字） ----------

function startLanBridge(): void {
  const codec = safeStorage.isEncryptionAvailable()
    ? {
        encrypt: (plain: string) => safeStorage.encryptString(plain).toString('base64'),
        decrypt: (cipher: string) => safeStorage.decryptString(Buffer.from(cipher, 'base64'))
      }
    : undefined

  const defaultRecvDir = defaultTransferReceiveDir()
  const savedRecvDir = getTransferReceiveDir()
  lanServer = new LanBridgeServer({
    dataDir: app.getPath('userData'),
    transferReceiveDir: savedRecvDir || defaultRecvDir,
    defaultTransferReceiveDir: defaultRecvDir,
    clipboardSyncEnabled: getClipboardSyncEnabled(),
    host: getLanBindAddress() || undefined,
    codec,
    callbacks: {
      getHelloState: () => {
        const targets = refineTargets(0)
        const primary = targets[0]
        return {
          micSelected: getMicrophoneId() === PHONE_MIC_ID,
          asrEngine: getAsrEngine(),
          muteWhileDictating: getMuteWhileDictating(),
          virtualMicReady: Boolean(virtualMicState.sinkDeviceId),
          virtualMicSinkLabel: virtualMicState.sinkLabel,
          virtualMicInputLabel: virtualMicState.pairedInputLabel,
          refineReady: Boolean(primary),
          refineModelLabel: primary ? `${primary.endpoint.name} · ${primary.model}` : '',
          ocrReady: resolveAvailableVisionTargets().length > 0
        }
      },
      getVirtualMicState: () => ({ ...virtualMicState }),

      onStudyQuery: queryListening,
      onVoiceControl: (action, session, token) => {
        if (!['begin','finish','cancel'].includes(action)) return controlStudy(action)
        if (session !== activeSystemMicSessionId || !virtualMicState.streaming) return '供音会话已结束'
        if (action === 'begin') {
          if (parallelTap?.remoteToken === token) return ''
          if (keys.phase !== 'idle' || localRecordingLifecycle !== 'idle' || parallelTap) return '电脑正在听写或处理，请稍候'
          if (!startParallelSystemMicDictation('dictate')) return lastShortcutFailure || '电脑端无法开始听写'
          const current = parallelTap as ParallelSystemMicTap | null
          if (!current) return '未开始听写'
          current.remoteToken = token
          const tapId = current.sessionId
          const timer = setTimeout(() => {
            if (parallelTap?.remoteToken === token && parallelTap.sessionId === tapId) cancelParallelSystemMicDictation('iPad 听写超过 5 分钟，已取消')
          }, 300_000)
          timer.unref()
          return ''
        }
        if (parallelTap?.remoteToken !== token) return '听写已结束或不属于本次请求'
        if (action === 'cancel') cancelParallelSystemMicDictation()
        else {
          localRecordingLifecycle = 'recognizing'
          void stopParallelSystemMicDictation().catch(() => {
            localRecordingLifecycle = 'idle'
            showAlert({id:'ipad-dictation',title:'听写处理失败',autoHideMs:3000})
          })
        }
        return ''
      },
      onAudioStart: async (msg, purpose) => {
        // ---------- 分支 A：电脑通用麦克风（供游戏 / Discord / 会议 / 录音软件使用，绝不触发 Saydra 识别或粘贴） ----------
        if (purpose === 'system_mic') {
          if (!virtualMicState.sinkDeviceId) {
            return {
              ok: false,
              error: '电脑端未配置虚拟音频输出端。请先安装 VB-CABLE，并在电脑 Saydra Link「设置 → 音频 → 电脑通用麦克风」中选择 CABLE Input。'
            }
          }
          if (phoneSessionId) {
            // 若此前存在听写残留，先干净结束
            phoneSessionId = null
            stopLivePreview(false)
            abortBailianStream()
            setView({ kind: 'idle' })
          }
          activeSystemMicSessionId = msg.sessionId
          virtualMicState = {
            ...virtualMicState,
            streaming: true,
            sampleRate: msg.sampleRate,
            encoding: msg.encoding,
            dsp: msg.dsp,
            error: undefined
          }
          bar?.webContents.send(LAN_IPC.vmicStart, {
            sinkDeviceId: virtualMicState.sinkDeviceId,
            muted: virtualMicState.muted,
            sampleRate: msg.sampleRate
          })
          broadcastLanStatus()
          return { ok: true }
        }

        // ---------- 分支 B：Saydra 听写模式（手机麦克风实时字幕与上屏） ----------
        stopSystemMicOutput()
        if (busy || phoneSessionId) return { ok: false, error: '电脑端正在处理上一条语音，请稍候' }
        if (getMicrophoneId() !== PHONE_MIC_ID) {
          showAlert({
            id: 'phone-mic-not-selected',
            title: '请先在设置中切换为「手机麦克风（局域网）」',
            description: '当前输入设备为电脑麦克风，已拒绝手机录音接入。',
            actions: [{ label: '打开设置', action: 'add-language', primary: true }],
            autoHideMs: 6000
          })
          return { ok: false, error: '电脑端麦克风未设为「手机麦克风（局域网）」' }
        }
        const problem = setupProblem()
        if (problem) {
          showAlert({
            id: 'setup',
            title: '还不能开始',
            description: problem,
            actions: [{ label: '打开设置', action: 'open-settings', primary: true }]
          })
          return { ok: false, error: problem }
        }

        void finishTracking()
        activeInputSource = 'phone-audio'
        mode = 'dictate'
        handsFree = true
        phoneSessionId = msg.sessionId
        remoteFsm.onPhoneAudioStarted(msg.sessionId, msg.triggerId)
        phoneStartedAt = Date.now()
        phoneFirstCaptionMs = null
        recordStartedAt = phoneStartedAt
        const seq = ++recordingSeq
        scheduleMute(seq)

        // 录音开始时快照目标焦点控件，用于结束后防止焦点漂移误贴
        phoneTargetFocus = await focusInfo(PASTE_CHECK_CHARS)
        inputBefore = Promise.resolve(phoneTargetFocus?.before ?? null)
        ctx = null
        void getFocusContext().then((c) => (ctx = c))

        loopDelay.reset()
        warmUpConnections()
        bar.webContents.send(IPC.clearAlert, null)
        bar.webContents.send(IPC.liveText, { settled: '', tail: '' })
        placeBar(bar)
        raiseBar(bar)
        setView(recordingView('phone-audio'))

        startAudioStream(
          (settled, tail) => {
            if (phoneFirstCaptionMs === null && (settled || tail)) {
              phoneFirstCaptionMs = Date.now() - phoneStartedAt
            }
            if (phoneSessionId) lanServer?.sendPartialCaption(phoneSessionId, settled, tail)
          },
          msg.refine === 'ai'
        )
        return { ok: true }
      },
      onAudioPcm: (sessionId, purpose, samples, _rms, sampleRate = 16_000) => {
        if (purpose === 'system_mic') {
          if (sessionId !== activeSystemMicSessionId) return
          // 1. 通用麦原始宽频音频（16kHz / 24kHz / 48kHz）持续无损直通给虚拟播放端（如 CABLE Input），永不中断
          bar?.webContents.send(LAN_IPC.vmicPcm, samples)
          if(studyMic===sessionId && studyWindow && !studyWindow.isDestroyed()){
            studyWindow.webContents.send('study:pcm',samples,sampleRate)
          }
          // 2. 仅当用户主动按下听写快捷键挂载了 parallelTap 时，才抗混叠下采样至 16kHz 并行拷贝给听写识别引擎
          if (parallelTap) {
            const pcm16k = sampleRate === 16_000 ? new Float32Array(samples) : resampleFloat32To16k(samples, sampleRate)
            parallelTap.chunks.push(pcm16k)
            parallelTap.totalSamples += pcm16k.length
            let sumSq = 0
            for (let i = 0; i < pcm16k.length; i++) sumSq += pcm16k[i] * pcm16k[i]
            const rms = pcm16k.length ? Math.sqrt(sumSq / pcm16k.length) : 0
            if (rms > parallelTap.peakRms) parallelTap.peakRms = rms
            if (rms >= 0.008) parallelTap.voicedMs += (pcm16k.length / 16_000) * 1000
            live?.push(pcm16k)
            bailianStream?.push(pcm16k)
          }
          return
        }
        if (sessionId !== phoneSessionId) return
        live?.push(samples)
        bailianStream?.push(samples)
      },
      onAudioEnd: async (finished: FinishedPhoneAudio): Promise<AudioResultPayload> => {
        // 通用麦克风模式结束：立刻清空残余缓冲并恢复静音，绝不触发识别、剪贴板或粘贴！
        if (finished.purpose === 'system_mic') {
          stopSystemMicOutput()
          return {
            type: 'audio.result',
            sessionId: finished.sessionId,
            purpose: 'system_mic',
            status: 'stopped'
          }
        }
        const capturedFocus = phoneTargetFocus
        const firstCaptionMs = phoneFirstCaptionMs
        phoneSessionId = null
        phoneTargetFocus = null
        phoneFirstCaptionMs = null
        return finishPhoneDictationAudio(finished, capturedFocus, firstCaptionMs, 'dictate', true)
      },
      onAudioCancel: (_sid, purpose, reason) => {
        if (purpose === 'system_mic') {
          stopSystemMicOutput()
          return
        }
        phoneSessionId = null
        phoneTargetFocus = null
        phoneFirstCaptionMs = null
        remoteFsm.onPhoneCancelledOrDisconnected(reason)
        stopLivePreview(false)
        abortBailianStream()
        void restoreAudio()
        busy = false
        activeInputSource = 'local'
        setView({ kind: 'idle' })
        if (reason === 'mode_switch') {
          showAlert({ id: 'phone-cancel', title: '手机已切换模式', description: '当前录音已取消，未粘贴。', autoHideMs: 2500 })
        }
      },
      onAudioAbortDisconnect: (_sid, purpose) => {
        if (purpose === 'system_mic') {
          stopSystemMicOutput()
          return
        }
        phoneSessionId = null
        phoneTargetFocus = null
        phoneFirstCaptionMs = null
        remoteFsm.onPhoneCancelledOrDisconnected('手机连接中断')
        stopLivePreview(false)
        abortBailianStream()
        void restoreAudio()
        busy = false
        activeInputSource = 'local'
        setView({ kind: 'idle' })
        showAlert({
          id: 'phone-disconnected',
          title: '手机连接已断开',
          description: '录音已自动中止并丢弃缓冲，未粘贴任何内容。',
          autoHideMs: 4000
        })
      },
      onTextSend: async (msg): Promise<TextAckPayload> => {
        if (collectingDraft() && deliverDraftPart(msg.text)) {
          return { type: 'text.ack', msgId: msg.msgId, status: 'pasted', text: msg.text, reason: 'draft_collected' }
        }
        activeInputSource = 'phone-text'
        bar.webContents.send(IPC.clearAlert, null)
        placeBar(bar)
        raiseBar(bar)
        setView(processingView('dictate', 'phone-text'))

        try {
          const currentFocus = await focusInfo(PASTE_CHECK_CHARS)
          const focusCtx = await getFocusContext().catch(() => null)
          const wantAi = msg.refine === 'ai'
          const tRef = performance.now()
          const refinedRes = await refineTextMessage(msg.text, focusCtx, currentFocus?.before ?? null, wantAi)
          const refineMs = Math.round(performance.now() - tRef)
          const finalText = refinedRes.text

          const guard = verifyTargetFocus('text', null, currentFocus)

          let status: 'pasted' | 'manual_copy' = 'pasted'
          if (refinedRes.snapshot.pendingConfirm) {
            status = 'manual_copy'
            setView({ kind: 'idle' })
            manualCopyAlert(finalText, '收到手机文字 · 等待确认输入', '可在主页对比原文/本地/AI 结果并确认粘贴，或直接复制。')
          } else if (!guard.allowed) {
            status = 'manual_copy'
            setView({ kind: 'idle' })
            manualCopyAlert(finalText, '收到手机文字 · 请手动复制', guard.detail)
          } else {
            const seq = ++recordingSeq
            const checkMissed = getPasteMissedAlert()
            let keySeqAtPaste = userKeySeq
            await pasteText(finalText, {
              before: checkMissed
                ? () => {
                    keySeqAtPaste = userKeySeq
                    return Promise.resolve(currentFocus)
                  }
                : undefined,
              landed: checkMissed ? (was) => checkPaste(was, finalText, keySeqAtPaste) : undefined,
              onSettled: (landed) => {
                if (seq !== recordingSeq) return
                if (landed === false && getPasteMissedAlert()) pasteMissedAlert(finalText)
              }
            })
            setView({ kind: 'done', source: 'phone-text' })
          }

          if (keepHistory()) {
            try {
              getDb().saveHistory({
                id: randomUUID(),
                mode: 'dictate',
                appName: focusCtx?.appName ?? null,
                title: focusCtx?.title ?? null,
                scene: focusCtx?.scene ?? null,
                durationMs: 0,
                voicedMs: 0,
                peakRms: 0,
                audioPath: null,
                createdAt: Date.now(),
                status: 'ok',
                rawText: msg.text,
                refinedText: finalText,
                asrEngine: null,
                model: refinedRes.model || 'phone-text',
                transcribeMs: 0,
                refineMs,
                error: null,
                selectedText: null,
                askResult: null
              })
              notifyHub('history')
            } catch (e) {
              console.warn('phone text history write failed', e)
            }
          }

          return {
            type: 'text.ack',
            msgId: msg.msgId,
            status,
            text: finalText,
            refined: refinedRes.refined,
            refineFallback: refinedRes.fallback,
            reason: guard.allowed ? null : (guard.reason ?? 'not_editable')
          }
        } catch (err) {
          setView({ kind: 'error' })
          return {
            type: 'text.ack',
            msgId: msg.msgId,
            status: 'error',
            reason: err instanceof Error ? err.message : String(err)
          }
        } finally {
          activeInputSource = 'local'
        }
      },
      onStatusChanged: (status) => {
        getHub()?.webContents.send(LAN_IPC.statusChanged, status)
        bar?.webContents.send(LAN_IPC.statusChanged, status)
        if (status.activeSource === 'idle' && !status.virtualMic.streaming) notifyUpdaterActivityIdle()
      },
      onAudioLevel: (level) => {
        getHub()?.webContents.send(LAN_IPC.audioLevel, level)
        bar?.webContents.send(LAN_IPC.audioLevel, level)
      },
      onTransferStateChanged: (state) => {
        getHub()?.webContents.send(TRANSFER_IPC.stateChanged, state)
        if (state.activeCount === 0) notifyUpdaterActivityIdle()
      },
      onTransferReceived: (item) => {
        // 收到手机发来的文字或图片时记录入万能剪贴板库，并登记防回环哈希
        const peerName = lanServer?.getStatus().connectedDevice?.name || 'Android 手机'
        if (item.kind === 'text' && item.text) {
          universalClipboard?.onPhoneReceivedText(item.text, peerName)
        } else if (item.kind === 'image' && item.localPath) {
          universalClipboard?.onPhoneReceivedImage(item.localPath, peerName)
        }
        notifyHub('transfer')
      },
      onPhoneConnectedChanged: (connected) => {
        universalClipboard?.onConnectionChanged(connected)
        if (!connected && remoteFsm.isActive()) {
          remoteFsm.onPhoneCancelledOrDisconnected('手机连接已断开')
        }
      },
      onRemoteAck: (ack) => {
        remoteFsm.onPhoneAck(ack)
      },
      onOcrRecognize: async (req) => {
        return executeStemOcr(req, true)
      },
      onDictSyncReceived: (incomingRules) => {
        const valid: SubjectDictRule[] = (Array.isArray(incomingRules) ? incomingRules : [])
          .filter((x: any) => x && typeof x.from === 'string' && typeof x.to === 'string' && x.from.trim())
          .map((x: any, idx: number) => ({
            id: typeof x.id === 'string' && x.id ? x.id : `sync-${Date.now()}-${idx}`,
            from: String(x.from).trim(),
            to: String(x.to).trim(),
            subjects: Array.isArray(x.subjects) && x.subjects.length ? x.subjects : ['all'],
            caseSensitive: Boolean(x.caseSensitive),
            enabled: x.enabled !== false,
            priority: Number.isFinite(x.priority) ? Number(x.priority) : 10
          }))
        if (!valid.length) return
        const cfg = getSubjectSpeechConfig()
        const merged = new Map<string, SubjectDictRule>()
        for (const r of cfg.subjectDictRules) merged.set(`${r.from.toLowerCase()}|${r.subjects.join(',')}`, r)
        for (const r of valid) merged.set(`${r.from.toLowerCase()}|${r.subjects.join(',')}`, r)
        const next = saveSubjectSpeechConfig({ subjectDictRules: [...merged.values()] })
        getHub()?.webContents.send(SPEECH_IPC.configChanged, next)
        notifyHub('dictionary')
      }
    }
  })

  universalClipboard = createUniversalClipboardController({
    dataDir: app.getPath('userData'),
    getLanServer: () => lanServer,
    onNotify: (msg) => showAlert({ id: 'clip-toast', title: msg, autoHideMs: 2500 }),
    onChanged: () => notifyHub('clipboard')
  })
  universalClipboard.start()

  // 默认关闭局域网接收器；仅当用户主动开启（lanEnabled=true）时才在选定的单个本地接口上启动监听。
  if (getLanEnabled()) {
    void lanServer
      .start(getLanBindAddress() || undefined)
      .then(() => {
        if (lanServer) setLanBindAddress(lanServer.currentBindAddress)
      })
      .catch((err) => {
        console.error('LAN bridge failed to start', err)
      })
  }
}

let quitCleanupDone = false
app.on('before-quit', (e) => {
  if (quitCleanupDone || (!mutedByUs && !isClipboardBusy() && !lanServer && !universalClipboard)) return
  e.preventDefault() // give speakers, LAN server and clipboard back before leaving
  quitCleanupDone = true
  const tasks: Promise<unknown>[] = []
  stopMouseHook?.()
  stopMouseHook = null
  stopKeyHook?.()
  stopKeyHook = null
  universalClipboard?.stop()
  universalClipboard = null
  if (lanServer) {
    const srv = lanServer
    lanServer = null
    tasks.push(srv.stop())
  }
  if (mutedByUs) tasks.push(restoreAudio())
  if (isClipboardBusy()) tasks.push(Promise.race([waitForClipboard(), new Promise((r) => setTimeout(r, 800))]))
  void Promise.allSettled(tasks).finally(() => app.quit())
})
app.on('second-instance', () => openHub())
app.on('window-all-closed', () => {}) // tray app: stay alive without windows

app.whenReady().then(() => {
  if (isMac) setUpMacApp()
  else app.setAppUserModelId('local.saydra.link')
  // Route model calls through Chromium's network stack so the system proxy applies.
  setFetch(net.fetch as typeof fetch)
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'media'))
  nativeTheme.themeSource = getAppearance()
  openStore()
  hydrateAsrUsageStats(getAsrUsageStatsSaved())
  hydrateBailianVocabularyCache(getBailianVocab())
  triggerBailianVocabSync()
  setInterval(() => void pruneHistory().then(() => notifyHub('history')), PRUNE_EVERY_MS)
  startHelper()
  // A crash mid-dictation may have left the speakers muted by us.
  if (getMutedByApp() && !SELFTEST_WAV && !LEARN_TEST) void setMuted(false).then((ok) => ok && setMutedByApp(false))

  // Load the local model in the background so the first dictation does not wait.
  if (getAsrEngine() === 'local')
    void preloadLocalAsr(modelsRoot()).catch((err) => console.warn('local ASR unavailable', err))
  bar = createFloatingBar(logBar)
  app.on('child-process-gone', (_e, d) => d.type === 'GPU' && logBar(`gpu process gone: ${d.reason}`))
  wireIpc()
  if (!SELFTEST_WAV && !LEARN_TEST && !HUB_SHOTS && !ALERT_SHOTS) startLanBridge()
  createTray()
  if (HUB_SHOTS) return void runHubShots(getDb(), HUB_SHOTS).catch((err) => (console.error(err), app.exit(1)))
  if (LEARN_TEST) return void (LEARN_TEST === 'track' ? runTrackTest() : runLearnTest()).catch((err) => (console.error(err), app.exit(1)))
  if (ALERT_SHOTS) return void runAlertShots(ALERT_SHOTS).catch((err) => (console.error(err), app.exit(1)))
  if (!SELFTEST_WAV) announceUpdated()
  initAutoLearn({ onLearned, log: (line) => appendLog('learn.log', line) })
  if (!SELFTEST_WAV) {
    startUpdater({
      enabled: getAutoUpdate,
      onChange: onUpdateState,
      log: (line) => appendLog('update.log', line),
      getBusyReason: () => {
        if (busy || keys.phase !== 'idle' || phoneSessionId || lanServer?.isPhoneRecording) {
          return '当前正在语音录音/识别'
        }
        if (virtualMicState.streaming) {
          return '当前正在使用电脑通用麦克风'
        }
        if (lanServer?.hasActiveTransfers) {
          return '当前正在传输文件'
        }
        return null
      }
    })
  }

  if (SELFTEST_WAV) {
    const seconds = Number(process.env.REA_SELFTEST_SECONDS) || 6
    // REA_SELFTEST_SHOTS=<dir> also saves screenshots of the bar for visual checks.
    const shots = process.env.REA_SELFTEST_SHOTS
    const shoot = (name: string) =>
      shots &&
      void bar.webContents
        .capturePage()
        .then((img) => writeFile(join(shots, `${name}.png`), img.toPNG()))
        .catch((err) => console.warn('screenshot failed', err))
    bar.webContents.once('did-finish-load', async () => {
      // The page subscribes to IPC in an effect, a moment after load.
      await new Promise((r) => setTimeout(r, 500))
      // macOS: load every CoreGraphics binding and ask the helper, so a broken
      // native call shows up on the build machine and not first on a tester's Mac.
      if (isMac) {
        console.log(`  mac permissions: ${JSON.stringify(await macPermissions(usesFn(), false))}`)
        console.log(`  mac front app: ${JSON.stringify(await platform.frontApp())}`)
        console.log(`  mac key tap run loop: ${(await probeRunLoop()) ? 'ok' : 'not serviced'}`)
      }
      const m = (process.env.REA_SELFTEST_MODE as DictationMode) || 'dictate'
      keyHandlers.onStart(m)
      setTimeout(() => shoot('1-recording'), 2000)
      setTimeout(() => keyHandlers.onHandsFree(), 3000)
      setTimeout(() => shoot('2-hands-free'), 3600)
      setTimeout(() => shoot('2b-live-text'), seconds * 1000 - 300) // the most live text
      setTimeout(() => {
        keyHandlers.onStop()
        setTimeout(() => shoot('3-refining'), 400)
        // REA_SELFTEST_CANCEL=early: Esc right after stopping, before the audio arrives
        if (process.env.REA_SELFTEST_CANCEL === 'early') selftestCancel()
      }, seconds * 1000)
    })
    setTimeout(() => {
      console.log('SELFTEST FAIL: timed out')
      app.exit(1)
    }, 90_000)
    return
  }

  if (isMac) watchMacAccess()
  else {
    if (!installKeyHook())
      bar.webContents.once('did-finish-load', () =>
        showAlert({ id: 'hook', title: '快捷键不可用', description: '无法安装全局键盘监听，请重启 Saydra。' })
      )
    syncMouseHookEnabled(getShortcutConfigV2().mouseHookEnabled)
    setInterval(() => {
      void platform
        .frontApp()
        .then((f) => {
          cachedFrontAppName = f?.appName ?? null
        })
        .catch(() => {})
    }, 900)
  }
  setInterval(() => keys.timeout(), 1000)
  if (setupProblem()) openHub('welcome')
  else if (isMac && !systemPreferences.isTrustedAccessibilityClient(false)) openHub('permissions')
  else if (!isHiddenLaunch()) openHub()
})
