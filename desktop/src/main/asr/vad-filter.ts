// 无效语音检测与短符号保护模块（参考 Speakmore 20ms 帧能量分析与防静音幻觉实践）：
// - 准确过滤纯静音与稳态环境噪声，避免无人说话时调用大模型或粘贴虚假幻觉文字
// - 保护单字母、单数字、单数学符号（如 x、3、π、α、+、=）不被过严时长阈值误杀

export interface VadAnalysis {
  hasSpeech: boolean
  voicedMs: number
  peakAmp: number
  meanRms: number
  noiseFloorRms: number
  snrRatio: number
  reason: 'ok' | 'too_quiet' | 'noise_only' | 'too_short'
}

export const SILENCE_PEAK_THRESHOLD = 0.005 // 参考 Speakmore：峰值 < 0.005（16-bit 约 160）直接判纯静音
export const MIN_SHORT_SYMBOL_VOICED_MS = 80 // 保护单字母/单数字/单符号（如说 "x" 或 "3"）
export const FRAME_MS = 20

/**
 * 基于 20ms 帧能量与背景噪声底噪估计的有效语音检测（无需额外重型 VAD 权重，零延迟）。
 */
export function analyzeSpeechActivity(samples: Float32Array, sampleRate = 16_000): VadAnalysis {
  if (!samples.length) {
    return { hasSpeech: false, voicedMs: 0, peakAmp: 0, meanRms: 0, noiseFloorRms: 0, snrRatio: 0, reason: 'too_quiet' }
  }

  const frameSamples = Math.max(1, Math.round((sampleRate * FRAME_MS) / 1000))
  const frameRmsList: number[] = []
  let peakAmp = 0
  let totalSq = 0

  for (let offset = 0; offset < samples.length; offset += frameSamples) {
    const end = Math.min(samples.length, offset + frameSamples)
    let sq = 0
    for (let i = offset; i < end; i++) {
      const a = Math.abs(samples[i])
      if (a > peakAmp) peakAmp = a
      sq += samples[i] * samples[i]
    }
    totalSq += sq
    frameRmsList.push(Math.sqrt(sq / (end - offset)))
  }

  const meanRms = Math.sqrt(totalSq / samples.length)
  if (peakAmp < SILENCE_PEAK_THRESHOLD) {
    return {
      hasSpeech: false,
      voicedMs: 0,
      peakAmp,
      meanRms,
      noiseFloorRms: meanRms,
      snrRatio: 1,
      reason: 'too_quiet'
    }
  }

  // 取能量最低的 25% 帧中位数作为环境噪声底噪，动态适应安静宿舍与嘈杂教室
  const sorted = [...frameRmsList].sort((a, b) => a - b)
  const floorIdx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.25))
  const noiseFloorRms = sorted[floorIdx]
  const activeThreshold = Math.max(0.004, noiseFloorRms * 2.2)

  let voicedFrames = 0
  let maxFrameRms = 0
  for (const r of frameRmsList) {
    if (r > maxFrameRms) maxFrameRms = r
    if (r >= activeThreshold) voicedFrames++
  }

  const voicedMs = voicedFrames * FRAME_MS
  const snrRatio = noiseFloorRms > 1e-6 ? maxFrameRms / noiseFloorRms : 10

  // 稳态纯白噪/风扇声（整段起伏极小、SNR < 1.35 且整体不大）判为环境噪声
  if (frameRmsList.length >= 12 && snrRatio < 1.35 && peakAmp < 0.04) {
    return { hasSpeech: false, voicedMs: 0, peakAmp, meanRms, noiseFloorRms, snrRatio, reason: 'noise_only' }
  }

  if (voicedMs < MIN_SHORT_SYMBOL_VOICED_MS) {
    return { hasSpeech: false, voicedMs, peakAmp, meanRms, noiseFloorRms, snrRatio, reason: 'too_short' }
  }

  return { hasSpeech: true, voicedMs, peakAmp, meanRms, noiseFloorRms, snrRatio, reason: 'ok' }
}

const VALID_SINGLE_SYMBOLS = /^[A-Za-z0-9+\-*/=<>≤≥≠≈±×÷√ππαβγθΔΩμ%°△∠⊥∥∈∉∪∩∅∑∞]$/

/**
 * 判断转写文本是否属于有意义的短单符号（单字母/单数字/单数学符号）或有效语句：
 * - 无声幻觉（"<无人声>", "None", 纯语气词 "嗯"/"啊" 且音频极弱）返回 false；
 * - 单个字母/数字/数学符号（如 "x", "3", "π"）返回 true，防止被误当噪音丢弃！
 */
export function isMeaningfulTranscript(text: string, peakAmp = 1): boolean {
  const clean = text.trim()
  if (!clean) return false
  if (clean === '<无人声>' || /^none$/i.test(clean)) return false
  // 保护单字母、单数字、单数学符号
  if (VALID_SINGLE_SYMBOLS.test(clean)) return peakAmp >= SILENCE_PEAK_THRESHOLD
  // 纯单字语气词在极低音量下视为静音幻觉
  if (/^[嗯啊呃额哦噢哈呵，。！？,.!?]+$/.test(clean) && peakAmp < 0.03) return false
  return clean.replace(/[\s\p{P}]/gu, '').length > 0
}
