// Saydra Link v0.5.0 三链路学科语音处理管道（完全本地 / 混合识别 / 多模态直出）
// 覆盖：Windows 本机听写、手机作为 Saydra 麦克风、手机传文字（严禁接入电脑通用系统麦克风）
import { randomUUID } from 'node:crypto'
import { selectDynamicHotwords } from '../shared/hotwords'
import {
  cleanOralFillers,
  transformSpeechText,
  type FormulaOutputFormat,
  type SpeechProcessMode,
  type SubjectMode,
  type VoiceCommandAction
} from '../shared/speech-engine'
import type { FocusContext } from '../shared/types'
import type { SpeechResultSnapshot, SubjectSpeechConfig } from '../shared/v050-types'
import { transcribeAndPolishDirectAudio } from './asr/multimodal-direct'
import { analyzeSpeechActivity, isMeaningfulTranscript } from './asr/vad-filter'
import { chatWithFallback, type ChatTarget } from './llm'
import { buildSubjectRefineSystemPrompt, postProcessModelOutput, wrapTranscriptForPolish } from './prompts'

export interface SpeechPipelineRunInput {
  source: 'local_mic' | 'phone_mic' | 'phone_text'
  rawTranscript: string
  pcmSamples?: Float32Array | null // 仅在有原始 PCM 且启用模式 C（多模态音频直出）或 VAD 检查时传入
  focusContext: FocusContext | null
  config: SubjectSpeechConfig
  userHotwords: readonly string[]
  inputBefore?: string | null
  heard?: string | null
  refineNotes?: string
  overrideSubject?: SubjectMode
  overrideFormat?: FormulaOutputFormat
  overrideProcessMode?: SpeechProcessMode
  overrideTargets?: ChatTarget[] // 供离线/自动化测试注入目标模型，避免触发 Electron settings
  signal?: AbortSignal
}

export interface SpeechPipelineRunOutput {
  snapshot: SpeechResultSnapshot
  command?: VoiceCommandAction
  emptyReason?: string
}

/**
 * 统一执行三链路学科与口语处理：
 * - 模式 A（local_only / processMode = raw 或 local_rules）：纯本地离线完成，零网络请求；
 * - 模式 B（hybrid，默认推荐）：本地 ASR → 本地学科规则 → 大模型智能纠错/润色，失败自动回退本地规则结果；
 * - 模式 C（multimodal_direct）：仅当用户显式开启 directAudioEnabled 且有 PCM 时，音频直发多模态模型，失败自动回退模式 B/A。
 */
export async function runSubjectSpeechPipeline(input: SpeechPipelineRunInput): Promise<SpeechPipelineRunOutput> {
  const t0 = performance.now()
  const cfg = input.config
  const subject = input.overrideSubject ?? cfg.subjectMode
  const format = input.overrideFormat ?? cfg.formulaFormat
  const processMode = input.overrideProcessMode ?? cfg.processMode
  const pipelineMode = cfg.pipelineMode
  const cleanOutput = (text: string) =>
    cfg.enableOralCleanup && processMode !== 'raw' && input.source !== 'phone_text'
      ? cleanOralFillers(text, cfg.personalStyle, cfg.enableAutoFormat)
      : text

  // 1. 若有原始 PCM，先做 20ms 能量 VAD + 短符号保护检查（纯静音直接返回空，绝不调大模型）
  let peakAmp = 1
  if (input.pcmSamples && input.pcmSamples.length > 0) {
    const vad = analyzeSpeechActivity(input.pcmSamples, 16_000)
    peakAmp = vad.peakAmp
    if (!vad.hasSpeech && !isMeaningfulTranscript(input.rawTranscript, vad.peakAmp)) {
      return {
        snapshot: {
          id: randomUUID(),
          createdAt: Date.now(),
          source: input.source,
          subject,
          detectedSubject: subject === 'auto' ? 'daily' : subject,
          format,
          processMode,
          pipelineMode,
          rawText: '',
          localText: '',
          aiText: null,
          finalText: '',
          pendingConfirm: false,
          elapsedMs: Math.round(performance.now() - t0)
        },
        emptyReason: vad.reason
      }
    }
  }

  // 2. 尝试模式 C（多模态音频直出）：必须由用户显式开启 directAudioEnabled 且存在有效模型服务
  const targets = input.overrideTargets ?? (await import('./providers')).refineTargets(0)
  if (
    pipelineMode === 'multimodal_direct' &&
    cfg.directAudioEnabled &&
    input.pcmSamples &&
    input.pcmSamples.length > 0 &&
    input.source !== 'phone_text' &&
    targets.length > 0
  ) {
    const primary = targets[0]
    const directModel = cfg.directAudioModel.trim() || primary.model
    const hotwords = selectDynamicHotwords({
      subject,
      userTerms: input.userHotwords,
      capabilityId: 'llm:multimodal_direct'
    })
    try {
      const directRes = await transcribeAndPolishDirectAudio({
        samples: input.pcmSamples,
        endpoint: primary.endpoint,
        model: directModel,
        timeoutMs: cfg.aiTimeoutMs || 25_000,
        signal: input.signal,
        promptCtx: {
          ctx: input.focusContext,
          subject,
          format,
          style: cfg.personalStyle,
          hotwords,
          customSubjectPrompts: cfg.customSubjectPrompts,
          appRules: cfg.appStyleRules,
          notes: input.refineNotes
        }
      })
      const localCheck = transformSpeechText(input.rawTranscript || directRes.text, {
        subject,
        format,
        style: cfg.personalStyle,
        enableOralCleanup: cfg.enableOralCleanup,
        enableDedup: cfg.enableDedup,
        enableSelfCorrection: cfg.enableSelfCorrection,
        enableAutoFormat: cfg.enableAutoFormat,
        enableProperNouns: cfg.enableProperNouns,
        enableVoiceCommands: cfg.enableVoiceCommands,
        customRules: cfg.subjectDictRules
      })
      const finalDirect = cleanOutput(directRes.text.trim())
      return {
        snapshot: {
          id: randomUUID(),
          createdAt: Date.now(),
          source: input.source,
          subject,
          detectedSubject: localCheck.detectedSubject,
          format,
          processMode,
          pipelineMode: 'multimodal_direct',
          rawText: input.rawTranscript || finalDirect,
          localText: localCheck.localConvertedText,
          aiText: finalDirect,
          finalText: finalDirect,
          pendingConfirm: cfg.confirmBeforePaste && Boolean(finalDirect),
          elapsedMs: Math.round(performance.now() - t0)
        },
        emptyReason: finalDirect ? undefined : 'no_speech_mark'
      }
    } catch {
      // 多模态直出失败自动无缝回退到模式 B/A（本地 ASR + 本地学科规则），不丢用户输入
    }
  }

  // 3. 无有效语音文本保护（同时放行单字母/单数字/单数学符号）
  if (!isMeaningfulTranscript(input.rawTranscript, peakAmp)) {
    return {
      snapshot: {
        id: randomUUID(),
        createdAt: Date.now(),
        source: input.source,
        subject,
        detectedSubject: subject === 'auto' ? 'daily' : subject,
        format,
        processMode,
        pipelineMode,
        rawText: input.rawTranscript,
        localText: '',
        aiText: null,
        finalText: '',
        pendingConfirm: false,
        elapsedMs: Math.round(performance.now() - t0)
      },
      emptyReason: 'empty_transcript'
    }
  }

  // 4. 执行本地结构化学科与智能口语整理（离线 100% 可用）
  const localRes = transformSpeechText(input.rawTranscript, {
    subject,
    format,
    style: cfg.personalStyle,
    enableOralCleanup: cfg.enableOralCleanup,
    enableDedup: cfg.enableDedup,
    enableSelfCorrection: cfg.enableSelfCorrection,
    enableAutoFormat: cfg.enableAutoFormat,
    enableProperNouns: cfg.enableProperNouns,
    enableVoiceCommands: cfg.enableVoiceCommands,
    customRules: cfg.subjectDictRules
  })

  if (localRes.command) {
    return {
      snapshot: {
        id: randomUUID(),
        createdAt: Date.now(),
        source: input.source,
        subject,
        detectedSubject: localRes.detectedSubject,
        format,
        processMode,
        pipelineMode,
        rawText: input.rawTranscript,
        localText: localRes.localConvertedText,
        aiText: null,
        finalText: '',
        pendingConfirm: false,
        elapsedMs: Math.round(performance.now() - t0)
      },
      command: localRes.command
    }
  }

  // 模式 A 或「原始识别 / 仅本地规则」：不调用大模型
  if (!localRes.localConvertedText.trim() || pipelineMode === 'local_only' || processMode === 'raw' || processMode === 'local_rules') {
    const finalLocal = processMode === 'raw' ? input.rawTranscript : localRes.localConvertedText
    return {
      snapshot: {
        id: randomUUID(),
        createdAt: Date.now(),
        source: input.source,
        subject,
        detectedSubject: localRes.detectedSubject,
        format,
        processMode,
        pipelineMode: 'local_only',
        rawText: input.rawTranscript,
        localText: localRes.localConvertedText,
        aiText: null,
        finalText: finalLocal,
        pendingConfirm: cfg.confirmBeforePaste && Boolean(finalLocal),
        elapsedMs: Math.round(performance.now() - t0)
      }
    }
  }

  // 5. 模式 B（混合识别）：本地学科预转换 → 大模型智能纠错/润色，失败自动回退本地结果
  if (!targets.length) {
    return {
      snapshot: {
        id: randomUUID(),
        createdAt: Date.now(),
        source: input.source,
        subject,
        detectedSubject: localRes.detectedSubject,
        format,
        processMode,
        pipelineMode: 'hybrid',
        rawText: input.rawTranscript,
        localText: localRes.localConvertedText,
        aiText: null,
        finalText: localRes.localConvertedText,
        pendingConfirm: cfg.confirmBeforePaste && Boolean(localRes.localConvertedText),
        elapsedMs: Math.round(performance.now() - t0),
        aiFallbackReason: '未配置大模型 API，已自动使用本地规则转换结果'
      }
    }
  }

  const hotwords = selectDynamicHotwords({
    subject: localRes.detectedSubject,
    userTerms: input.userHotwords,
    capabilityId: 'llm:polish'
  })

  const systemPrompt = buildSubjectRefineSystemPrompt({
    ctx: input.focusContext,
    subject: localRes.detectedSubject,
    format,
    style: cfg.personalStyle,
    hotwords,
    customSubjectPrompts: cfg.customSubjectPrompts,
    appRules: cfg.appStyleRules,
    inputBefore: input.inputBefore,
    heard: input.heard,
    notes: input.refineNotes,
    polishEnabled: processMode === 'ai_polish'
  })

  const userMsg = wrapTranscriptForPolish(input.rawTranscript, localRes.localConvertedText)

  try {
    const aiReply = await chatWithFallback(targets, systemPrompt, userMsg, {
      timeoutMs: cfg.aiTimeoutMs || 15_000,
      signal: input.signal
    })
    const cleanedAi = cleanOutput(postProcessModelOutput(aiReply.text))
    const finalOut = cleanedAi || localRes.localConvertedText
    return {
      snapshot: {
        id: randomUUID(),
        createdAt: Date.now(),
        source: input.source,
        subject,
        detectedSubject: localRes.detectedSubject,
        format,
        processMode,
        pipelineMode: 'hybrid',
        rawText: input.rawTranscript,
        localText: localRes.localConvertedText,
        aiText: cleanedAi || null,
        finalText: finalOut,
        pendingConfirm: cfg.confirmBeforePaste && Boolean(finalOut),
        elapsedMs: Math.round(performance.now() - t0)
      }
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return {
      snapshot: {
        id: randomUUID(),
        createdAt: Date.now(),
        source: input.source,
        subject,
        detectedSubject: localRes.detectedSubject,
        format,
        processMode,
        pipelineMode: 'hybrid',
        rawText: input.rawTranscript,
        localText: localRes.localConvertedText,
        aiText: null,
        finalText: localRes.localConvertedText,
        pendingConfirm: cfg.confirmBeforePaste && Boolean(localRes.localConvertedText),
        elapsedMs: Math.round(performance.now() - t0),
        aiFallbackReason: `AI 整理超时或失败（${reason.slice(0, 60)}），已自动回退本地规则结果`
      }
    }
  }
}
