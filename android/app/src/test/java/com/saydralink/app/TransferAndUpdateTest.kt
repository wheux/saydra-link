package com.saydralink.app

import com.saydralink.app.data.ClipboardPrivacy
import com.saydralink.app.data.MigrationBackup
import com.saydralink.app.data.PairedHost
import com.saydralink.app.data.RefineMode
import com.saydralink.app.data.TransferStore
import com.saydralink.app.network.AppUpdater
import com.saydralink.app.speech.FormulaOutputFormat
import com.saydralink.app.speech.SubjectMode
import com.saydralink.app.speech.SubjectSpeechEngine
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.concurrent.Callable
import java.util.concurrent.Executors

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

        // 风险 2 修复验证：缺少或非法 SHA-256 时必须拒绝解析/安装
        val noShaManifest = """
            {
              "versionCode": 6,
              "versionName": "0.5.0",
              "apkFileName": "SaydraLink-0.5.0-release.apk",
              "apkUrl": "https://github.com/wheux/saydra-link/releases/download/v0.5.0/SaydraLink-0.5.0-release.apk"
            }
        """.trimIndent()
        assertNull(AppUpdater.parseManifestJson(noShaManifest))
    }

    @Test
    fun concurrentAtomicAllocation_neverCollides() {
        val tmpDir = Files.createTempDirectory("saydra-atomic-test").toFile()
        val pool = Executors.newFixedThreadPool(8)
        try {
            val tasks = (1..10).map {
                Callable { TransferStore.allocateUniqueFileAtomic(tmpDir, "notes.pdf").name }
            }
            val names = pool.invokeAll(tasks).map { it.get() }.toSet()
            assertEquals(10, names.size)
        } finally {
            pool.shutdownNow()
            tmpDir.deleteRecursively()
        }
    }

    @Test
    fun clipboardPrivacy_detectsSensitiveContentAndAllowsNormalText() {
        assertNotNull(ClipboardPrivacy.detectSensitiveReason("您的验证码是 582914，请勿泄露"))
        assertNotNull(ClipboardPrivacy.detectSensitiveReason("sk-proj-1234567890abcdef1234567890"))
        assertNotNull(ClipboardPrivacy.detectSensitiveReason("password=SecretPassword99"))
        assertNotNull(ClipboardPrivacy.detectSensitiveReason("4532 0151 1283 0366"))
        assertNull(ClipboardPrivacy.detectSensitiveReason("今天下午复习数学导数和物理动量"))
        assertTrue(ClipboardPrivacy.isUrl("https://github.com/wheux/saydra-link"))
        assertFalse(ClipboardPrivacy.isUrl("普通文字不是链接"))
    }

    @Test
    fun subjectSpeechEngine_sharedRulesMatchAcrossSubjects() {
        val rulesFile = File("src/main/assets/rules/subject-rules.json")
        assertTrue("共享规则文件必须存在", rulesFile.exists())
        SubjectSpeechEngine.loadFromJson(rulesFile.readText(Charsets.UTF_8))

        val mathOut = SubjectSpeechEngine.transform("X的平方加二X加一", SubjectMode.MATH, FormulaOutputFormat.UNICODE)
        assertTrue(mathOut.convertedText.contains("x²"))

        val mathLatex = SubjectSpeechEngine.transform("十的负三次方", SubjectMode.MATH, FormulaOutputFormat.LATEX)
        assertTrue(mathLatex.convertedText.contains("10^{-3}"))

        val physOut = SubjectSpeechEngine.transform("F等于MA，十米每二次方秒", SubjectMode.PHYSICS, FormulaOutputFormat.UNICODE)
        assertTrue(physOut.convertedText.contains("F = ma"))
        assertTrue(physOut.convertedText.contains("10 m/s²"))

        val chemIon = SubjectSpeechEngine.transform("硫酸根离子和三价铁离子", SubjectMode.CHEMISTRY, FormulaOutputFormat.UNICODE)
        assertTrue(chemIon.convertedText.contains("SO₄²⁻"))
        assertTrue(chemIon.convertedText.contains("Fe³⁺"))

        val chemContext = SubjectSpeechEngine.transform("硫酸为什么可以和这个物质反应", SubjectMode.CHEMISTRY, FormulaOutputFormat.UNICODE)
        assertTrue(chemContext.convertedText.contains("硫酸"))
        assertFalse(chemContext.convertedText.contains("H₂SO₄"))

        val bioOut = SubjectSpeechEngine.transform("大A小a自交得到子一代和子二代", SubjectMode.BIOLOGY, FormulaOutputFormat.UNICODE)
        assertTrue(bioOut.convertedText.contains("Aa × Aa"))
        assertTrue(bioOut.convertedText.contains("F₁"))
        assertTrue(bioOut.convertedText.contains("F₂"))

        val dailyOut = SubjectSpeechEngine.transform("今天下午派人去取快递", SubjectMode.DAILY, FormulaOutputFormat.UNICODE)
        assertTrue(dailyOut.convertedText.contains("派人"))
        assertFalse(dailyOut.convertedText.contains("π"))
    }
}
