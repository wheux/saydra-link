// 模式 C：多模态音频直出适配器（参考 Speakmore native audio 链路）
// - 仅当用户显式开启「多模态音频直出」并确认将音频发往所选模型服务商时才会调用
// - 将 16 kHz Mono PCM 封装为内存 WAV（不写盘）通过 OpenAI 兼容 input_audio 发给支持音频输入的模型
// - 失败、超时或不支持音频输入时抛出结构化错误，由调用方自动无缝回退到模式 B/A（本地 ASR + 本地规则）
import { encodeWav16kMono } from '../lan/protocol'
import { apiRequest } from '../llm'
import type { Endpoint } from '../llm'
import {
  buildDirectAudioSystemPrompt,
  DIRECT_AUDIO_TASK_REMINDER,
  postProcessModelOutput,
  type PromptBuildContext
} from '../prompts'

export interface DirectAudioResult {
  text: string
  usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number }
  elapsedMs: number
}

/**
 * 调用支持音频输入的 OpenAI 兼容多模态接口（如 Qwen-Omni、GPT-Audio-Mini、Gemini OpenAI 兼容网关等）。
 * 注意：绝不把 temperature 设为 0（遵循 Speakmore 实测防截断/防下划线幻觉结论）。
 */
export async function transcribeAndPolishDirectAudio(params: {
  samples: Float32Array
  sampleRate?: number
  endpoint: Endpoint
  model: string
  promptCtx: PromptBuildContext
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<DirectAudioResult> {
  const t0 = performance.now()
  const wavBuf = encodeWav16kMono(params.samples, params.sampleRate ?? 16_000)
  const audioBase64 = Buffer.from(wavBuf).toString('base64')
  const systemPrompt = buildDirectAudioSystemPrompt(params.promptCtx)

  const body = {
    model: params.model,
    messages: [
      { role: 'system', content: systemPrompt },
      {
        role: 'user',
        content: [
          {
            type: 'input_audio',
            input_audio: {
              data: audioBase64,
              format: 'wav'
            }
          },
          {
            type: 'text',
            text: DIRECT_AUDIO_TASK_REMINDER
          }
        ]
      }
    ]
  }

  const res = (await apiRequest(
    params.endpoint,
    '/chat/completions',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    },
    {
      timeoutMs: params.timeoutMs ?? 25_000,
      signal: params.signal
    }
  )) as {
    choices?: Array<{ message?: { content?: string } }>
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
  }
  const rawContent = String(res?.choices?.[0]?.message?.content ?? '')
  const text = postProcessModelOutput(rawContent)
  const u = res?.usage
  return {
    text,
    usage: u
      ? {
          promptTokens: u.prompt_tokens,
          completionTokens: u.completion_tokens,
          totalTokens: u.total_tokens
        }
      : undefined,
    elapsedMs: Math.round(performance.now() - t0)
  }
}
