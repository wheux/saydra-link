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
}
