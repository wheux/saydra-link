package com.saydralink.app.speech

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import java.util.Locale

/**
 * 模式二「传文字」系统听写封装：
 * - 完全在手机本地/系统服务完成语音转文字，绝不向电脑发送任何音频。
 * - 若手机无可用系统听写服务，明确报告原因并提示改用输入法语音键盘或手动输入。
 */
class SystemSpeechInput(private val context: Context) {

    data class Availability(val available: Boolean, val detail: String)

    private var recognizer: SpeechRecognizer? = null

    fun checkAvailability(): Availability {
        val ok = SpeechRecognizer.isRecognitionAvailable(context)
        return if (ok) {
            Availability(true, "系统听写服务可用")
        } else {
            Availability(
                false,
                "本机未安装或未启用系统语音识别服务（RecognitionService）。请直接使用手机输入法自带的语音键盘听写，或手动输入后点击「发到电脑」。"
            )
        }
    }

    fun start(
        onReady: () -> Unit,
        onPartial: (String) -> Unit,
        onFinal: (String) -> Unit,
        onError: (String) -> Unit
    ) {
        val avail = checkAvailability()
        if (!avail.available) {
            onError(avail.detail)
            return
        }
        destroy()
        val sr = runCatching { SpeechRecognizer.createSpeechRecognizer(context) }.getOrNull()
        if (sr == null) {
            onError("无法创建系统听写实例，请改用手机键盘听写或手动输入。")
            return
        }
        recognizer = sr
        sr.setRecognitionListener(object : RecognitionListener {
            override fun onReadyForSpeech(params: Bundle?) = onReady()
            override fun onBeginningOfSpeech() = Unit
            override fun onRmsChanged(rmsdB: Float) = Unit
            override fun onBufferReceived(buffer: ByteArray?) = Unit
            override fun onEndOfSpeech() = Unit
            override fun onEvent(eventType: Int, params: Bundle?) = Unit

            override fun onPartialResults(partialResults: Bundle?) {
                val text = partialResults
                    ?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                    ?.firstOrNull()
                    ?.trim()
                    .orEmpty()
                if (text.isNotEmpty()) onPartial(text)
            }

            override fun onResults(results: Bundle?) {
                val text = results
                    ?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                    ?.firstOrNull()
                    ?.trim()
                    .orEmpty()
                destroy()
                onFinal(text)
            }

            override fun onError(error: Int) {
                destroy()
                onError(describeError(error))
            }
        })

        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_LANGUAGE, Locale.CHINA.toLanguageTag())
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
        }
        runCatching { sr.startListening(intent) }.onFailure {
            destroy()
            onError("启动系统听写失败：${it.message ?: "未知错误"}。请改用输入法语音键盘或手动输入。")
        }
    }

    fun stopListening() {
        runCatching { recognizer?.stopListening() }
    }

    fun destroy() {
        val sr = recognizer
        recognizer = null
        if (sr != null) {
            runCatching { sr.cancel() }
            runCatching { sr.destroy() }
        }
    }

    private fun describeError(code: Int): String = when (code) {
        SpeechRecognizer.ERROR_AUDIO -> "音频采集失败，请检查麦克风权限"
        SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "缺少麦克风权限，请在系统设置中授权"
        SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT ->
            "系统听写服务网络连接失败，可改用手机输入法自带语音键盘或手动输入"
        SpeechRecognizer.ERROR_NO_MATCH -> "未识别到清晰语音，请重试或改用键盘输入"
        SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "长时间未检测到说话"
        SpeechRecognizer.ERROR_SERVER -> "系统听写服务返回异常，可改用输入法语音键盘"
        SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> "系统听写服务正忙，请稍后再试"
        SpeechRecognizer.ERROR_CLIENT -> "听写已停止"
        else -> "系统听写暂不可用（错误码 $code），请直接使用输入法语音键盘或手动输入"
    }
}
