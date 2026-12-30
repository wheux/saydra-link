package com.saydralink.app

import com.saydralink.app.data.MigrationBackup
import com.saydralink.app.data.PairedHost
import com.saydralink.app.data.RefineMode
import com.saydralink.app.data.TransferStore
import com.saydralink.app.network.AppUpdater
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.nio.file.Files

class TransferAndUpdateTest {

    @Test
    fun sanitizeAndUniqueFileName_neverOverwritesExisting() {
        assertEquals("report.pdf", TransferStore.sanitizeFileName("../../evil/path/report.pdf"))
        assertEquals("a_b_c.zip", TransferStore.sanitizeFileName("a:b*c.zip"))

        val tmpDir = Files.createTempDirectory("saydra-unique-test").toFile()
        try {
            val f0 = TransferStore.allocateUniqueFile(tmpDir, "exam.pdf")
            assertEquals("exam.pdf", f0.name)
            f0.writeText("first")

            // 模拟 exam (1).pdf.part 正在下载中
            File(tmpDir, "exam (1).pdf.part").writeText("downloading")

            val f2 = TransferStore.allocateUniqueFile(tmpDir, "exam.pdf")
            assertEquals("exam (2).pdf", f2.name)
            f2.writeText("second")

            // 原文件未被覆盖
            assertEquals("first", f0.readText())
        } finally {
            tmpDir.deleteRecursively()
        }
    }

    @Test
    fun migrationBackup_roundTripAndTamperProtection() {
        val host = PairedHost(
            serverId = "srv-001",
            ips = listOf("192.168.1.7", "10.0.0.5"),
            activeIp = "192.168.1.7",
            port = 48765,
            certFingerprint = "aa:bb:cc:dd",
            deviceId = "dev_12345678",
            deviceToken = "super-secret-token-xyz-987654",
            pcName = "My-Windows-PC"
        )
        val snap = MigrationBackup.Snapshot(
            host = host,
            draftText = "计算 X² - S² = -3\n第二行保留",
            draftMsgId = "msg-uuid-1",
            micRefineMode = RefineMode.AI,
            textRefineMode = RefineMode.RAW
        )

        val encrypted = MigrationBackup.exportEncrypted(snap, "pass-2026")
        // 确认明文 Token 不泄露在导出文件中
        assertFalse(encrypted.contains("super-secret-token-xyz-987654"))
        assertFalse(encrypted.contains("My-Windows-PC"))

        // 正确口令可完整还原
        val restored = MigrationBackup.importEncrypted(encrypted, "pass-2026")
        assertEquals(host, restored.host)
        assertEquals(snap.draftText, restored.draftText)
        assertEquals(snap.draftMsgId, restored.draftMsgId)
        assertEquals(RefineMode.AI, restored.micRefineMode)
        assertEquals(RefineMode.RAW, restored.textRefineMode)

        // 错误口令必须拒绝
        try {
            MigrationBackup.importEncrypted(encrypted, "wrong-pass")
            fail("错误口令应当解密失败")
        } catch (_: IllegalArgumentException) {
            // expected
        }
    }

    @Test
    fun appUpdater_urlAllowlistVersionCompareAndManifestParsing() {
        assertTrue(AppUpdater.isAllowedHttpsUrl("https://api.github.com/repos/wheux/saydra-link/releases/latest"))
        assertTrue(AppUpdater.isAllowedHttpsUrl("https://github.com/wheux/saydra-link/releases/download/v0.4.1/SaydraLink-0.4.1-release.apk"))
        assertFalse(AppUpdater.isAllowedHttpsUrl("http://github.com/wheux/saydra-link/releases/latest"))
        assertFalse(AppUpdater.isAllowedHttpsUrl("https://evil.example.com/fake.apk"))

        assertTrue(AppUpdater.isNewer(4, "0.4.0", 5, "0.4.1"))
        assertFalse(AppUpdater.isNewer(5, "0.4.1", 5, "0.4.1"))
        assertFalse(AppUpdater.isNewer(5, "0.4.1", 4, "0.4.0"))
        assertTrue(AppUpdater.isNewer(4, "0.4.0", 0, "0.4.1"))

        val manifestJson = """
            {
              "versionCode": 5,
              "versionName": "0.4.1",
              "apkFileName": "SaydraLink-0.4.1-release.apk",
              "apkUrl": "https://github.com/wheux/saydra-link/releases/download/v0.4.1/SaydraLink-0.4.1-release.apk",
              "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
              "notes": ["支持剪贴板与双向文件互传", "支持应用内更新"]
            }
        """.trimIndent()
        val parsed = AppUpdater.parseManifestJson(manifestJson)
        assertNotNull(parsed)
        assertEquals(5, parsed!!.versionCode)
        assertEquals("0.4.1", parsed.versionName)
        assertEquals(2, parsed.releaseNotes.size)
    }
}
