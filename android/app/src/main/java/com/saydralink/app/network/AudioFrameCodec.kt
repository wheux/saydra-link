package com.saydralink.app.network

import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.UUID
import kotlin.math.sqrt

/**
 * 与 Windows 端 desktop/src/main/lan/protocol.ts 字节级对齐的音频帧编解码器：
 * Header (24 bytes, Big-Endian):
 *   [0..1]   magic = 0x534C ("SL")
 *   [2]      version = 1
 *   [3]      flags = 0
 *   [4..19]  sessionUuid (16 bytes)
 *   [20..23] seq (uint32)
 * Payload:
 *   PCM 16-bit Signed Little-Endian Mono 16000 Hz
 */
object AudioFrameCodec {
    const val MAGIC: Short = 0x534C
    const val VERSION: Byte = 1
    const val HEADER_BYTES = 24
    const val SAMPLE_RATE = 16_000
    const val CHANNELS = 1
    const val FRAME_MS = 40
    const val FRAME_SAMPLES = (SAMPLE_RATE * FRAME_MS) / 1000 // 640 samples
    const val FRAME_BYTES = FRAME_SAMPLES * 2 // 1280 bytes

    fun encodeFrame(sessionId: UUID, seq: Int, pcmBytes: ByteArray, length: Int = pcmBytes.size): ByteArray {
        require(length > 0 && length % 2 == 0) { "PCM 16-bit 字节长度必须为正偶数" }
        val out = ByteArray(HEADER_BYTES + length)
        val header = ByteBuffer.wrap(out, 0, HEADER_BYTES).order(ByteOrder.BIG_ENDIAN)
        header.putShort(MAGIC)
        header.put(VERSION)
        header.put(0)
        header.putLong(sessionId.mostSignificantBits)
        header.putLong(sessionId.leastSignificantBits)
        header.putInt(seq)
        System.arraycopy(pcmBytes, 0, out, HEADER_BYTES, length)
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
