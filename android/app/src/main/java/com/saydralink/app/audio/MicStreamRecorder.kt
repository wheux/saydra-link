package com.saydralink.app.audio

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import com.saydralink.app.network.AudioFrameCodec
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

/**
 * 手机实体麦克风采集器：
 * - 固定采集 16 kHz / 16-bit LE / Mono，每 40 ms (1280 B) 回调一帧。
 * - 默认全程仅驻留内存，绝不写盘保存录音。
 * - 修复风险 10：使用互斥锁确保 AudioRecord 在正常停止、异常读错误或断线时严格只释放一次且必定释放，杜绝死循环与资源泄漏。
 */
class MicStreamRecorder {
    data class StopSummary(val totalFrames: Int, val totalSamples: Long)

    private val running = AtomicBoolean(false)
    private val releaseLock = Any()
    @Volatile private var audioRecord: AudioRecord? = null
    @Volatile private var worker: Thread? = null
    @Volatile private var frameCount = 0
    @Volatile private var sampleCount = 0L

    val isRecording: Boolean
        get() = running.get()

    @SuppressLint("MissingPermission")
    fun start(
        onFrame: (seq: Int, pcmBytes: ByteArray, length: Int, rms: Float) -> Unit,
        onError: (String) -> Unit
    ): Boolean {
        if (!running.compareAndSet(false, true)) return false
        frameCount = 0
        sampleCount = 0L

        val minBuf = AudioRecord.getMinBufferSize(
            AudioFrameCodec.SAMPLE_RATE,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT
        )
        if (minBuf <= 0) {
            running.set(false)
            onError("当前设备不支持 16 kHz 单声道麦克风采集（code=$minBuf）")
            return false
        }
        val bufferSize = maxOf(minBuf * 2, AudioFrameCodec.FRAME_BYTES * 8)

        val record = createAudioRecord(bufferSize)
        if (record == null || record.state != AudioRecord.STATE_INITIALIZED) {
            runCatching { record?.release() }
            running.set(false)
            onError("无法初始化手机麦克风，请确认未授予冲突占用且已允许麦克风权限")
            return false
        }

        synchronized(releaseLock) {
            audioRecord = record
        }
        worker = thread(start = true, name = "SaydraLink-MicStream", priority = Thread.MAX_PRIORITY) {
            val frameBuf = ByteArray(AudioFrameCodec.FRAME_BYTES)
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
    private fun createAudioRecord(bufferSize: Int): AudioRecord? {
        val sources = listOf(
            MediaRecorder.AudioSource.VOICE_RECOGNITION,
            MediaRecorder.AudioSource.MIC
        )
        for (src in sources) {
            val candidate = runCatching {
                AudioRecord(
                    src,
                    AudioFrameCodec.SAMPLE_RATE,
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
        val shouldRelease = synchronized(releaseLock) {
            if (audioRecord === target) {
                audioRecord = null
                true
            } else {
                false
            }
        }
        if (!shouldRelease) return
        runCatching {
            if (target.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                target.stop()
            }
        }
        runCatching { target.release() }
    }
}
