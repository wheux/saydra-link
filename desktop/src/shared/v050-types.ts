// Saydra Link v0.5.0 万能剪贴板与学科语音配置共享类型
import type { AppStyleRule } from '../main/prompts'
import type {
  FormulaOutputFormat,
  PersonalStyle,
  SpeechProcessMode,
  SubjectDictRule,
  SubjectMode,
  VoicePipelineMode
} from './speech-engine'

export interface UniversalClipboardConfig {
  historyEnabled: boolean
  syncPcToPhone: boolean
  syncPhoneToPc: boolean
  syncMode: 'auto' | 'manual'
  sensitiveFilterEnabled: boolean
  blacklistApps: string[]
  maxItems: number
  retentionDays: number // 0 表示永久保留
  openPanelShortcut: string // 默认 CommandOrControl+Alt+V（避开 Win+V）
  quickSendShortcut: string // 默认 CommandOrControl+Alt+C
  pausedUntil: number // 0 未暂停；-1 永久暂停；>0 暂停至该时间戳
}

export const DEFAULT_CLIPBOARD_CONFIG: UniversalClipboardConfig = {
  historyEnabled: true,
  syncPcToPhone: false,
  syncPhoneToPc: true,
  syncMode: 'auto',
  sensitiveFilterEnabled: true,
  blacklistApps: ['1password.exe', 'keepass.exe', 'keepassxc.exe', 'bitwarden.exe', 'enpass.exe'],
  maxItems: 500,
  retentionDays: 30,
  openPanelShortcut: 'CommandOrControl+Alt+V',
  quickSendShortcut: 'CommandOrControl+Alt+C',
  pausedUntil: 0
}

export interface SubjectSpeechConfig {
  subjectMode: SubjectMode // 当前使用（自动记住上次）
  defaultSubjectMode: SubjectMode // 启动默认学科模式
  formulaFormat: FormulaOutputFormat // unicode / latex / markdown
  processMode: SpeechProcessMode // raw / local_rules / hybrid_ai / ai_polish
  pipelineMode: VoicePipelineMode // local_only / hybrid / multimodal_direct
  directAudioEnabled: boolean // 必须用户显式开启并知情音频发往所选服务商
  directAudioModel: string
  personalStyle: PersonalStyle
  enableOralCleanup: boolean
  enableDedup: boolean
  enableSelfCorrection: boolean
  enableAutoFormat: boolean
  enableProperNouns: boolean
  enableVoiceCommands: boolean // 默认关闭，避免日常说话误触发
  confirmBeforePaste: boolean // false 自动输入；true 确认后输入
  aiTimeoutMs: number
  customSubjectPrompts: Partial<Record<SubjectMode, string>>
  appStyleRules: AppStyleRule[]
  subjectDictRules: SubjectDictRule[]
}

export const DEFAULT_SUBJECT_SPEECH_CONFIG: SubjectSpeechConfig = {
  subjectMode: 'auto',
  defaultSubjectMode: 'auto',
  formulaFormat: 'unicode',
  processMode: 'hybrid_ai',
  pipelineMode: 'hybrid',
  directAudioEnabled: false,
  directAudioModel: '',
  personalStyle: 'natural',
  enableOralCleanup: true,
  enableDedup: true,
  enableSelfCorrection: true,
  enableAutoFormat: true,
  enableProperNouns: true,
  enableVoiceCommands: false,
  confirmBeforePaste: false,
  aiTimeoutMs: 15_000,
  customSubjectPrompts: {},
  appStyleRules: [],
  subjectDictRules: [
    { id: 'def-x', from: '艾克斯', to: 'x', subjects: ['math', 'physics'], caseSensitive: false, enabled: true, priority: 20 },
    { id: 'def-alpha', from: '阿尔法', to: 'α', subjects: ['math', 'physics'], caseSensitive: false, enabled: true, priority: 20 },
    { id: 'def-beta', from: '贝塔', to: 'β', subjects: ['math', 'physics'], caseSensitive: false, enabled: true, priority: 20 },
    { id: 'def-theta', from: '西塔', to: 'θ', subjects: ['math', 'physics'], caseSensitive: false, enabled: true, priority: 20 },
    { id: 'def-delta', from: '德尔塔', to: 'Δ', subjects: ['math', 'physics', 'chemistry'], caseSensitive: false, enabled: true, priority: 20 }
  ]
}

export interface SpeechResultSnapshot {
  id: string
  createdAt: number
  source: 'local_mic' | 'phone_mic' | 'phone_text'
  subject: SubjectMode
  detectedSubject: Exclude<SubjectMode, 'auto'>
  format: FormulaOutputFormat
  processMode: SpeechProcessMode
  pipelineMode: VoicePipelineMode
  rawText: string
  localText: string
  aiText: string | null
  finalText: string
  pendingConfirm: boolean
  elapsedMs: number
  aiFallbackReason?: string | null
}

export type ClipboardItemKind = 'text' | 'image' | 'link'
export type ClipboardCategory = 'all' | 'text' | 'image' | 'link' | 'favorite'
export type ClipboardOrigin = 'local' | 'pc_to_phone' | 'phone_to_pc'

export interface ClipboardHistoryItem {
  id: string
  kind: ClipboardItemKind
  contentHash: string
  text: string | null
  imagePath: string | null
  thumbDataUrl: string | null
  mimeType: string | null
  sizeBytes: number
  sourceDevice: string
  sourceApp: string | null
  origin: ClipboardOrigin
  favorite: boolean
  pinned: boolean
  createdAt: number
  updatedAt: number
}

export interface ClipboardCacheStats {
  totalCount: number
  favoriteCount: number
  imageCount: number
  cacheBytes: number
  cacheDir: string
}

export interface ClipboardQuery {
  category?: ClipboardCategory
  search?: string
  limit?: number
  offset?: number
}
