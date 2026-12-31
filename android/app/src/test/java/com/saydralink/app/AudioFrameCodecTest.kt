package com.saydralink.app

import com.saydralink.app.network.AudioFrameCodec
import com.saydralink.app.network.PinnedTlsFactory
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.UUID

class AudioFrameCodecTest {
    @Test
    fun encodeFrameMatchesWindowsProtocolHeader() {
        val sid = UUID.fromString("12345678-9abc-4def-8123-456789abcdef")
        val pcm = ByteArray(1280) { i -> (i and 0xFF).toByte() }
        val encoded = AudioFrameCodec.encodeFrame(sid, 42, pcm)

        assertEquals(24 + 1280, encoded.size)
        val bb = ByteBuffer.wrap(encoded).order(ByteOrder.BIG_ENDIAN)
        assertEquals(0x534C.toShort(), bb.short)
        assertEquals(1.toByte(), bb.get())
        assertEquals(0.toByte(), bb.get())
        val msb = bb.long
        val lsb = bb.long
        assertEquals(sid, UUID(msb, lsb))
        assertEquals(42, bb.int)
    }

    @Test
    fun computeRmsDetectsSignalAndSilence() {
        val silent = ByteArray(1280)
        assertEquals(0f, AudioFrameCodec.computeRms(silent), 0.0001f)

        val tone = ByteArray(1280)
        val bb = ByteBuffer.wrap(tone).order(ByteOrder.LITTLE_ENDIAN)
        for (i in 0 until 640) {
            bb.putShort(16384)
        }
        val rms = AudioFrameCodec.computeRms(tone)
        assertTrue("Expected RMS around 0.5, got $rms", rms in 0.49f..0.51f)
    }

    @Test
    fun shortCodeFormatsFirstEightHexChars() {
        val fp = "a1b2c3d4e5f6070811223344556677889900aabbccddeeff0011223344556677"
        assertEquals("A1B2-C3D4", PinnedTlsFactory.shortCodeOf(fp))
    }

    @Test
    fun encode48kHzLowLatencyImaAdpcmAchieves4xCompression() {
        val sid = UUID.fromString("abcdef01-2345-4678-9abc-def012345678")
        val frameBytes = AudioFrameCodec.frameBytesFor(AudioFrameCodec.SAMPLE_RATE_HD, AudioFrameCodec.FRAME_MS_LOW_LATENCY)
        assertEquals(1920, frameBytes) // 960 samples * 2 bytes

        val pcm = ByteArray(frameBytes)
        val bbIn = ByteBuffer.wrap(pcm).order(ByteOrder.LITTLE_ENDIAN)
        for (i in 0 until 960) {
            val s = (kotlin.math.sin(i * 0.15) * 12000).toInt().toShort()
            bbIn.putShort(s)
        }

        val packet = AudioFrameCodec.encodeFrame(sid, 7, pcm, frameBytes, useAdpcm = true)
        // 24B header + 4B ADPCM state header + ceil(959 / 2) = 24 + 4 + 480 = 508 bytes (vs 1944 bytes raw)
        assertEquals(24 + 4 + 480, packet.size)
        val bbOut = ByteBuffer.wrap(packet).order(ByteOrder.BIG_ENDIAN)
        assertEquals(0x534C.toShort(), bbOut.short)
        assertEquals(1.toByte(), bbOut.get())
        assertEquals(AudioFrameCodec.FLAG_IMA_ADPCM, bbOut.get())
    }
}
