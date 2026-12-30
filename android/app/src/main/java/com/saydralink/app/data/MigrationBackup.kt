package com.saydralink.app.data

import org.json.JSONArray
import org.json.JSONObject
import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.PBEKeySpec
import javax.crypto.spec.SecretKeySpec

/**
 * 加密数据迁移包（PBKDF2WithHmacSHA256 + AES-256-GCM）：
 * - 用于 Android 切换正式发布签名（需卸载旧开发签名包再装新包）或换机时完整保留配对电脑、草稿与偏好设置；
 * - 导出文件全程密文存储，绝不以明文落盘设备 Token；口令错误或文件被篡改时 GCM 认证直接失败。
 */
object MigrationBackup {
    private const val FORMAT_VERSION = 1
    private const val PBKDF2_ITERATIONS = 120_000
    private const val KEY_BITS = 256
    private const val SALT_BYTES = 16
    private const val IV_BYTES = 12
    private const val GCM_TAG_BITS = 128

    data class Snapshot(
        val host: PairedHost?,
        val draftText: String,
        val draftMsgId: String,
        val micRefineMode: RefineMode,
        val textRefineMode: RefineMode,
        val exportedAt: Long = System.currentTimeMillis()
    )

    fun exportEncrypted(snapshot: Snapshot, passphrase: String): String {
        val cleanPass = passphrase.trim()
        require(cleanPass.length >= 4) { "迁移口令至少需要 4 位字符" }

        val plainJson = JSONObject().apply {
            put("v", FORMAT_VERSION)
            put("exportedAt", snapshot.exportedAt)
            put("draftText", snapshot.draftText)
            put("draftMsgId", snapshot.draftMsgId)
            put("micRefineMode", snapshot.micRefineMode.wireValue)
            put("textRefineMode", snapshot.textRefineMode.wireValue)
            if (snapshot.host != null) {
                val h = snapshot.host
                put(
                    "host",
                    JSONObject().apply {
                        put("serverId", h.serverId)
                        put("ips", JSONArray().apply { h.ips.forEach { put(it) } })
                        put("activeIp", h.activeIp)
                        put("port", h.port)
                        put("certFingerprint", h.certFingerprint)
                        put("deviceId", h.deviceId)
                        put("deviceToken", h.deviceToken)
                        put("pcName", h.pcName)
                    }
                )
            }
        }.toString().toByteArray(Charsets.UTF_8)

        val rng = SecureRandom()
        val salt = ByteArray(SALT_BYTES).also { rng.nextBytes(it) }
        val iv = ByteArray(IV_BYTES).also { rng.nextBytes(it) }
        val key = deriveKey(cleanPass, salt)

        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, iv))
        val ciphertext = cipher.doFinal(plainJson)

        val b64 = Base64.getEncoder()
        return JSONObject().apply {
            put("format", "saydra-link-migration")
            put("version", FORMAT_VERSION)
            put("kdf", "PBKDF2WithHmacSHA256")
            put("iterations", PBKDF2_ITERATIONS)
            put("salt", b64.encodeToString(salt))
            put("iv", b64.encodeToString(iv))
            put("data", b64.encodeToString(ciphertext))
        }.toString(2)
    }

    fun importEncrypted(bundleJson: String, passphrase: String): Snapshot {
        val cleanPass = passphrase.trim()
        require(cleanPass.isNotEmpty()) { "请输入迁移口令" }

        val envelope = JSONObject(bundleJson)
        require(envelope.optString("format") == "saydra-link-migration") { "不是有效的 Saydra Link 迁移文件" }
        val iterations = envelope.optInt("iterations", PBKDF2_ITERATIONS).coerceIn(10_000, 500_000)
        val b64 = Base64.getDecoder()
        val salt = b64.decode(envelope.getString("salt"))
        val iv = b64.decode(envelope.getString("iv"))
        val ciphertext = b64.decode(envelope.getString("data"))

        val key = deriveKey(cleanPass, salt, iterations)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, iv))
        val plain = try {
            String(cipher.doFinal(ciphertext), Charsets.UTF_8)
        } catch (t: Throwable) {
            throw IllegalArgumentException("口令不正确或迁移文件已损坏", t)
        }

        val obj = JSONObject(plain)
        val hostObj = obj.optJSONObject("host")
        val host = if (hostObj != null) {
            val ipsArr = hostObj.optJSONArray("ips") ?: JSONArray()
            val ips = buildList {
                for (i in 0 until ipsArr.length()) {
                    val v = ipsArr.optString(i)
                    if (v.isNotBlank()) add(v)
                }
            }
            val activeIp = hostObj.getString("activeIp")
            PairedHost(
                serverId = hostObj.optString("serverId", ""),
                ips = if (ips.isEmpty()) listOf(activeIp) else ips,
                activeIp = activeIp,
                port = hostObj.getInt("port"),
                certFingerprint = hostObj.getString("certFingerprint"),
                deviceId = hostObj.getString("deviceId"),
                deviceToken = hostObj.getString("deviceToken"),
                pcName = hostObj.optString("pcName", "Windows 电脑")
            )
        } else {
            null
        }

        val micRefine = if (obj.optString("micRefineMode") == "ai") RefineMode.AI else RefineMode.RAW
        val textRefine = if (obj.optString("textRefineMode") == "ai") RefineMode.AI else RefineMode.RAW

        return Snapshot(
            host = host,
            draftText = obj.optString("draftText", ""),
            draftMsgId = obj.optString("draftMsgId", ""),
            micRefineMode = micRefine,
            textRefineMode = textRefine,
            exportedAt = obj.optLong("exportedAt", 0L)
        )
    }

    private fun deriveKey(passphrase: String, salt: ByteArray, iterations: Int = PBKDF2_ITERATIONS): SecretKeySpec {
        val spec = PBEKeySpec(passphrase.toCharArray(), salt, iterations, KEY_BITS)
        val factory = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256")
        val bytes = factory.generateSecret(spec).encoded
        return SecretKeySpec(bytes, "AES")
    }
}
