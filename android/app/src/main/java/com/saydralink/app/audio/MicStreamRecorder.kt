package com.saydralink.app.audio

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.AutomaticGainControl
import android.media.audiofx.NoiseSuppressor
import com.saydralink.app.network.AudioFrameCodec
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

/**
 * 手机实体麦克风采集器（v0.6.0 升级）：
 * - 支持 16 kHz 标准听写与 48 kHz 高清宽频（20ms 超低延迟帧）通用麦克风模式。
 * - 支持挂载 Android 原生硬件 DSP：回声消除（AcousticEchoCanceler）、环境降噪（NoiseSuppressor）与自动增益（AutomaticGainControl）。
 * - 默认全程仅驻留内存，绝不写盘保存录音。
 * - 使用互斥锁确保 AudioRecord 与全部 DSP 句柄严格释放一次且必定释放，杜绝资源泄漏。
 */
class MicStreamRecorder {
    data class StopSummary(val totalFrames: Int, val totalSamples: Long)
    data class CaptureOptions(
        val sampleRate: Int = AudioFrameCodec.SAMPLE_RATE,
        val frameMs: Int = AudioFrameCodec.FRAME_MS,
        val enableAec: Boolean = false,
        val enableNs: Boolean = false,
        val enableAgc: Boolean = false
    )

    private val running = AtomicBoolean(false)
    private val releaseLock = Any()
    @Volatile private var audioRecord: AudioRecord? = null
    @Volatile private var aecEffect: AcousticEchoCanceler? = null
    @Volatile private var nsEffect: NoiseSuppressor? = null
    @Volatile private var agcEffect: AutomaticGainControl? = null
    @Volatile private var worker: Thread? = null
    @Volatile private var frameCount = 0
    @Volatile private var sampleCount = 0L

    val isRecording: Boolean
        get() = running.get()

    @SuppressLint("MissingPermission")
    fun start(
        options: CaptureOptions = CaptureOptions(),
        onFrame: (seq: Int, pcmBytes: ByteArray, length: Int, rms: Float) -> Unit,
        onError: (String) -> Unit
    ): Boolean {
        if (!running.compareAndSet(false, true)) return false
        frameCount = 0
        sampleCount = 0L

        val targetRate = options.sampleRate
        val frameBytes = AudioFrameCodec.frameBytesFor(targetRate, options.frameMs)
        val minBuf = AudioRecord.getMinBufferSize(
            targetRate,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT
        )
        if (minBuf <= 0) {
            running.set(false)
            onError("当前设备不支持 ${targetRate / 1000} kHz 单声道麦克风采集（code=$minBuf）")
            return false
        }
        val bufferSize = maxOf(minBuf * 2, frameBytes * 8)

        val record = createAudioRecord(targetRate, bufferSize, preferCommunication = options.enableAec)
        if (record == null || record.state != AudioRecord.STATE_INITIALIZED) {
            runCatching { record?.release() }
            running.set(false)
            onError("无法初始化手机麦克风，请确认未授予冲突占用且已允许麦克风权限")
            return false
        }

        val sessionId = record.audioSessionId
        val createdAec = if (options.enableAec && runCatching { AcousticEchoCanceler.isAvailable() }.getOrDefault(false)) {
            runCatching { AcousticEchoCanceler.create(sessionId)?.apply { enabled = true } }.getOrNull()
        } else null
        val createdNs = if (options.enableNs && runCatching { NoiseSuppressor.isAvailable() }.getOrDefault(false)) {
            runCatching { NoiseSuppressor.create(sessionId)?.apply { enabled = true } }.getOrNull()
        } else null
        val createdAgc = if (options.enableAgc && runCatching { AutomaticGainControl.isAvailable() }.getOrDefault(false)) {
            runCatching { AutomaticGainControl.create(sessionId)?.apply { enabled = true } }.getOrNull()
        } else null

        synchronized(releaseLock) {
            audioRecord = record
            aecEffect = createdAec
            nsEffect = createdNs
            agcEffect = createdAgc
        }
        worker = thread(start = true, name = "SaydraLink-MicStream", priority = Thread.MAX_PRIORITY) {
            val frameBuf = ByteArray(frameBytes)
            var seq = 0
            var fatalReadError = false
            try {
                record.startRecording()
                while (running.get() && !fatalReadError) {
                    var offset = 0
                    while (offset < frameBuf.size && running.get()) {
                        val n = record.read(frameBuf, offset, frameBuf.size - offset)
                        if (n < 0) {
                            fatalReadError = true
                            if (running.get()) onError("麦克风读取异常（code=$n）")
                            break
                        }
                        if (n == 0) break
                        offset += n
                    }
                    if (!running.get() || fatalReadError) break
                    val evenLen = offset and 0x7FFFFFFE
                    if (evenLen > 0) {
                        val rms = AudioFrameCodec.computeRms(frameBuf, evenLen)
                        val copy = frameBuf.copyOf(evenLen)
                        onFrame(seq, copy, evenLen, rms)
                        seq++
                        frameCount = seq
                        sampleCount += (evenLen / 2).toLong()
                    }
                }
            } catch (t: Throwable) {
                if (running.get()) onError(t.message ?: "麦克风采集异常")
            } finally {
                running.set(false)
                releaseRecordOnce(record)
            }
        }
        return true
    }

    fun stop(): StopSummary {
        running.set(false)
        val rec = synchronized(releaseLock) { audioRecord }
        if (rec != null) {
            runCatching {
                if (rec.recordingState == AudioRecord.RECORDSTATE_RECORDING) rec.stop()
            }
        }
        val t = worker
        if (t != null && t !== Thread.currentThread()) {
            runCatching { t.join(700) }
        }
        worker = null
        releaseRecordOnce(rec)
        return StopSummary(frameCount, sampleCount)
    }

    @SuppressLint("MissingPermission")
    private fun createAudioRecord(sampleRate: Int, bufferSize: Int, preferCommunication: Boolean): AudioRecord? {
        val sources = if (preferCommunication) {
            listOf(
                MediaRecorder.AudioSource.VOICE_COMMUNICATION,
                MediaRecorder.AudioSource.VOICE_RECOGNITION,
                MediaRecorder.AudioSource.MIC
            )
        } else {
            listOf(
                MediaRecorder.AudioSource.VOICE_RECOGNITION,
                MediaRecorder.AudioSource.MIC
            )
        }
        for (src in sources) {
            val candidate = runCatching {
                AudioRecord(
                    src,
                    sampleRate,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    bufferSize
                )
            }.getOrNull()
            if (candidate != null && candidate.state == AudioRecord.STATE_INITIALIZED) {
                return candidate
            }
            runCatching { candidate?.release() }
        }
        return null
    }

    private fun releaseRecordOnce(target: AudioRecord?) {
        if (target == null) return
        var aec: AcousticEchoCanceler? = null
        var ns: NoiseSuppressor? = null
        var agc: AutomaticGainControl? = null
        val shouldRelease = synchronized(releaseLock) {
            if (audioRecord === target) {
                audioRecord = null
                aec = aecEffect
                ns = nsEffect
                agc = agcEffect
                aecEffect = null
                nsEffect = null
                agcEffect = null
                true
            } else {
                false
            }
        }
        if (!shouldRelease) return
        runCatching { aec?.release() }
        runCatching { ns?.release() }
        runCatching { agc?.release() }
        runCatching {
            if (target.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                target.stop()
            }
        }
        runCatching { target.release() }
    }
}
