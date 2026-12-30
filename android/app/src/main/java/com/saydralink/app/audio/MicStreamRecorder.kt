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
 * - 停止、取消或断线时在 finally 中立刻 stop + release，及时归还系统麦克风。
 */
class MicStreamRecorder {
    data class StopSummary(val totalFrames: Int, val totalSamples: Long)

    private val running = AtomicBoolean(false)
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

        audioRecord = record
        worker = thread(start = true, name = "SaydraLink-MicStream", priority = Thread.MAX_PRIORITY) {
            val frameBuf = ByteArray(AudioFrameCodec.FRAME_BYTES)
            var seq = 0
            try {
                record.startRecording()
                while (running.get()) {
                    var offset = 0
                    while (offset < frameBuf.size && running.get()) {
                        val n = record.read(frameBuf, offset, frameBuf.size - offset)
                        if (n < 0) {
                            if (running.get()) onError("麦克风读取异常（code=$n）")
                            break
                        }
                        if (n == 0) break
                        offset += n
                    }
                    if (!running.get()) break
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
                releaseRecord(record)
                if (audioRecord === record) audioRecord = null
            }
        }
        return true
    }

    fun stop(): StopSummary {
        running.set(false)
        val rec = audioRecord
        if (rec != null) {
            runCatching { rec.stop() }
        }
        runCatching { worker?.join(600) }
        worker = null
        releaseRecord(rec)
        audioRecord = null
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

    private fun releaseRecord(record: AudioRecord?) {
        if (record == null) return
        runCatching {
            if (record.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                record.stop()
            }
        }
        runCatching { record.release() }
    }
}
