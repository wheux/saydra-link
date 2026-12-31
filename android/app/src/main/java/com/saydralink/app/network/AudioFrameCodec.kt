package com.saydralink.app.network

import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.UUID
import kotlin.math.ceil
import kotlin.math.sqrt

/**
 * 与 Windows 端 desktop/src/main/lan/protocol.ts 字节级对齐的音频帧编解码器：
 * Header (24 bytes, Big-Endian):
 *   [0..1]   magic = 0x534C ("SL")
 *   [2]      version = 1
 *   [3]      flags (0x00 = PCM16LE, 0x01 = IMA-ADPCM 4:1 自同步低带宽帧)
 *   [4..19]  sessionUuid (16 bytes)
 *   [20..23] seq (uint32)
 */
object AudioFrameCodec {
    const val MAGIC: Short = 0x534C
    const val VERSION: Byte = 1
    const val FLAG_PCM16LE: Byte = 0
    const val FLAG_IMA_ADPCM: Byte = 0x01
    const val HEADER_BYTES = 24
    const val SAMPLE_RATE = 16_000
    const val SAMPLE_RATE_HD = 48_000
    const val CHANNELS = 1
    const val FRAME_MS = 40
    const val FRAME_MS_LOW_LATENCY = 20
    const val FRAME_SAMPLES = (SAMPLE_RATE * FRAME_MS) / 1000 // 640 samples
    const val FRAME_BYTES = FRAME_SAMPLES * 2 // 1280 bytes

    private val IMA_INDEX_TABLE = intArrayOf(-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8)
    private val IMA_STEP_TABLE = intArrayOf(
        7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97,
        107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796,
        876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871,
        5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623,
        27086, 29794, 32767
    )

    fun frameBytesFor(sampleRate: Int, frameMs: Int): Int {
        val samples = ((sampleRate * frameMs) / 1000).coerceAtLeast(160)
        return samples * 2
    }

    /**
     * 将 16-bit PCM LE 样本编码为自包含预测头的 IMA-ADPCM 4:1 数据块（与 desktop protocol.ts 完全一致）。
     */
    fun encodeImaAdpcmPayload(pcmBytes: ByteArray, length: Int = pcmBytes.size, initialStepIndex: Int = 0): ByteArray {
        val sampleCount = length / 2
        require(sampleCount > 0) { "IMA-ADPCM 输入样本不能为空" }
        val firstLo = pcmBytes[0].toInt() and 0xFF
        val firstHi = pcmBytes[1].toInt()
        var predictor = ((firstHi shl 8) or firstLo).toShort().toInt()
        var stepIndex = initialStepIndex.coerceIn(0, 88)
        val remaining = sampleCount - 1
        val bodyBytes = ceil(remaining / 2.0).toInt().coerceAtLeast(1)
        val out = ByteArray(4 + bodyBytes)
        out[0] = (predictor and 0xFF).toByte()
        out[1] = ((predictor shr 8) and 0xFF).toByte()
        out[2] = stepIndex.toByte()
        out[3] = (remaining and 1).toByte()
        if (remaining == 0) {
            out[4] = 0
            return out
        }

        var bytePos = 4
        var lowNibble = -1
        for (i in 1 until sampleCount) {
            val lo = pcmBytes[i * 2].toInt() and 0xFF
            val hi = pcmBytes[i * 2 + 1].toInt()
            val sample = ((hi shl 8) or lo).toShort().toInt()
            val step = IMA_STEP_TABLE[stepIndex]
            var diff = sample - predictor
            var nibble = 0
            if (diff < 0) {
                nibble = 8
                diff = -diff
            }
            var vpdiff = step shr 3
            if (diff >= step) {
                nibble = nibble or 4
                diff -= step
                vpdiff += step
            }
            if (diff >= (step shr 1)) {
                nibble = nibble or 2
                diff -= (step shr 1)
                vpdiff += (step shr 1)
            }
            if (diff >= (step shr 2)) {
                nibble = nibble or 1
                vpdiff += (step shr 2)
            }

            if ((nibble and 8) != 0) predictor -= vpdiff else predictor += vpdiff
            predictor = predictor.coerceIn(-32768, 32767)
            stepIndex = (stepIndex + IMA_INDEX_TABLE[nibble]).coerceIn(0, 88)

            if (lowNibble < 0) {
                lowNibble = nibble and 0x0F
            } else {
                out[bytePos++] = (lowNibble or ((nibble and 0x0F) shl 4)).toByte()
                lowNibble = -1
            }
        }
        if (lowNibble >= 0) {
            out[bytePos++] = lowNibble.toByte()
        }
        return if (bytePos == out.size) out else out.copyOf(bytePos)
    }

    fun encodeFrame(
        sessionId: UUID,
        seq: Int,
        pcmBytes: ByteArray,
        length: Int = pcmBytes.size,
        useAdpcm: Boolean = false
    ): ByteArray {
        require(length > 0 && length % 2 == 0) { "PCM 16-bit 字节长度必须为正偶数" }
        val payload = if (useAdpcm) encodeImaAdpcmPayload(pcmBytes, length) else pcmBytes
        val payloadLen = if (useAdpcm) payload.size else length
        val flags = if (useAdpcm) FLAG_IMA_ADPCM else FLAG_PCM16LE
        val out = ByteArray(HEADER_BYTES + payloadLen)
        val header = ByteBuffer.wrap(out, 0, HEADER_BYTES).order(ByteOrder.BIG_ENDIAN)
        header.putShort(MAGIC)
        header.put(VERSION)
        header.put(flags)
        header.putLong(sessionId.mostSignificantBits)
        header.putLong(sessionId.leastSignificantBits)
        header.putInt(seq)
        System.arraycopy(payload, 0, out, HEADER_BYTES, payloadLen)
        return out
    }

    /**
     * 计算 PCM 16-bit LE 缓冲区的归一化 RMS（0.0 ~ 1.0）。
     */
    fun computeRms(pcmBytes: ByteArray, length: Int = pcmBytes.size): Float {
        val count = length / 2
        if (count <= 0) return 0f
        var sumSq = 0.0
        var i = 0
        while (i + 1 < length) {
            val lo = pcmBytes[i].toInt() and 0xFF
            val hi = pcmBytes[i + 1].toInt()
            val sample = ((hi shl 8) or lo).toShort().toDouble() / 32768.0
            sumSq += sample * sample
            i += 2
        }
        return sqrt(sumSq / count).toFloat().coerceIn(0f, 1f)
    }
}
