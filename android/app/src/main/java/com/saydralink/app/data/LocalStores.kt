package com.saydralink.app.data

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import org.json.JSONArray
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID

/**
 * 持久化已配对电脑身份与凭据（Android Keystore AES256-GCM + 同步 commit 刷盘）：
 * - 强杀进程或切后台绝不丢凭据。
 * - 若 Keystore 临时异常，不静默切到空存储覆盖已配对状态。
 * - 支持 DHCP 换 IP 或手动更新地址时完整保留原授权凭据。
 */
class PairingStore(context: Context) {
    private val appContext = context.applicationContext
    private val metaPrefs = appContext.getSharedPreferences("saydra_link_pairing_meta", Context.MODE_PRIVATE)

    data class LoadResult(val host: PairedHost?, val storageError: String? = null)

    private fun openSecurePrefs(): Pair<SharedPreferences?, String?> {
        return try {
            val masterKey = MasterKey.Builder(appContext)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()
            val enc = EncryptedSharedPreferences.create(
                appContext,
                "saydra_link_pairing_secure",
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
            )
            enc to null
        } catch (t: Throwable) {
            // 仅当此前从未写过加密存储时才降级到私有回退存储；避免 Keystore 偶发波动时读取到空 fallback 误判未配对
            val everEncrypted = metaPrefs.getBoolean("ever_encrypted", false)
            if (everEncrypted) {
                null to "安全凭据库暂时不可用（${t.javaClass.simpleName}），已保留原配对记录，请稍后重试"
            } else {
                appContext.getSharedPreferences("saydra_link_pairing_fallback", Context.MODE_PRIVATE) to null
            }
        }
    }

    fun loadDetailed(): LoadResult {
        val (prefs, err) = openSecurePrefs()
        if (prefs == null) return LoadResult(null, err)
        val deviceId = prefs.getString("deviceId", null) ?: return LoadResult(null)
        val token = prefs.getString("deviceToken", null) ?: return LoadResult(null)
        val fp = prefs.getString("certFingerprint", null) ?: return LoadResult(null)
        val activeIp = prefs.getString("activeIp", null) ?: return LoadResult(null)
        val port = prefs.getInt("port", 0)
        if (port <= 0) return LoadResult(null)
        val ipsJson = prefs.getString("ips", "[]") ?: "[]"
        val arr = runCatching { JSONArray(ipsJson) }.getOrDefault(JSONArray())
        val ips = buildList {
            for (i in 0 until arr.length()) {
                val v = arr.optString(i)
                if (v.isNotBlank()) add(v)
            }
            if (isEmpty()) add(activeIp)
        }
        return LoadResult(
            PairedHost(
                serverId = prefs.getString("serverId", "") ?: "",
                ips = ips,
                activeIp = activeIp,
                port = port,
                certFingerprint = fp,
                deviceId = deviceId,
                deviceToken = token,
                pcName = prefs.getString("pcName", "Windows 电脑") ?: "Windows 电脑"
            )
        )
    }

    fun load(): PairedHost? = loadDetailed().host

    fun save(host: PairedHost) {
        val (prefs, _) = openSecurePrefs()
        val target = prefs ?: appContext.getSharedPreferences("saydra_link_pairing_fallback", Context.MODE_PRIVATE)
        if (prefs != null) {
            metaPrefs.edit().putBoolean("ever_encrypted", true).commit()
        }
        val arr = JSONArray()
        host.ips.distinct().forEach { arr.put(it) }
        // 使用 commit() 同步刷盘，确保配对后立即强杀 App 也不会丢失配对
        target.edit()
            .putString("serverId", host.serverId)
            .putString("ips", arr.toString())
            .putString("activeIp", host.activeIp)
            .putInt("port", host.port)
            .putString("certFingerprint", host.certFingerprint)
            .putString("deviceId", host.deviceId)
            .putString("deviceToken", host.deviceToken)
            .putString("pcName", host.pcName)
            .commit()
    }

    /**
     * 复用原授权仅更新电脑地址（用于 DHCP 换 IP 自动发现或用户手动改地址）。
     */
    fun updateAddress(newIp: String, newPort: Int, updatedPcName: String? = null, updatedServerId: String? = null): PairedHost? {
        val current = load() ?: return null
        val mergedIps = (listOf(newIp) + current.ips).distinct().take(6)
        val updated = current.copy(
            serverId = updatedServerId?.takeIf { it.isNotBlank() } ?: current.serverId,
            ips = mergedIps,
            activeIp = newIp,
            port = newPort,
            pcName = updatedPcName?.takeIf { it.isNotBlank() } ?: current.pcName
        )
        save(updated)
        return updated
    }

    fun clear() {
        val (prefs, _) = openSecurePrefs()
        prefs?.edit()?.clear()?.commit()
        appContext.getSharedPreferences("saydra_link_pairing_fallback", Context.MODE_PRIVATE).edit().clear().commit()
        metaPrefs.edit().putBoolean("ever_encrypted", false).commit()
    }
}

/**
 * 持久化「传文字」草稿与幂等 msgId：
 * - 断线、发送失败、切换模式、重启 App 均保留草稿与同一个 msgId，重试绝不重复粘贴。
 * - 用户修改草稿内容时自动刷新 msgId；收到电脑确认后清空草稿。
 */
class DraftStore(context: Context) {
    private val prefs = context.getSharedPreferences("saydra_link_draft", Context.MODE_PRIVATE)

    data class Draft(val text: String, val msgId: String)

    fun load(): Draft {
        val text = prefs.getString("text", "") ?: ""
        val msgId = prefs.getString("msgId", null) ?: UUID.randomUUID().toString()
        return Draft(text, msgId)
    }

    fun updateText(newText: String): Draft {
        val current = load()
        val nextId = if (newText == current.text) current.msgId else UUID.randomUUID().toString()
        prefs.edit()
            .putString("text", newText)
            .putString("msgId", nextId)
            .apply()
        return Draft(newText, nextId)
    }

    fun clear() {
        prefs.edit()
            .putString("text", "")
            .putString("msgId", UUID.randomUUID().toString())
            .apply()
    }
}

/**
 * 脱敏诊断日志存储（最近 120 条）：
 * 仅记录断线类别、重连尝试结果、局域网发现与配对状态变化；严禁写入 Token、配对码或任何用户音频/文本内容。
 */
class DiagLogStore(context: Context) {
    private val prefs = context.getSharedPreferences("saydra_link_diag", Context.MODE_PRIVATE)
    private val timeFmt = SimpleDateFormat("MM-dd HH:mm:ss", Locale.US)

    @Synchronized
    fun append(event: String, detail: String = ""): List<String> {
        val line = "${timeFmt.format(Date())} [$event]${if (detail.isNotBlank()) " $detail" else ""}"
        val list = readAll().toMutableList()
        list.add(line)
        val trimmed = if (list.size > 120) list.takeLast(120) else list
        val arr = JSONArray()
        trimmed.forEach { arr.put(it) }
        prefs.edit().putString("lines", arr.toString()).apply()
        return trimmed
    }

    @Synchronized
    fun readAll(): List<String> {
        val raw = prefs.getString("lines", "[]") ?: "[]"
        val arr = runCatching { JSONArray(raw) }.getOrDefault(JSONArray())
        return buildList {
            for (i in 0 until arr.length()) {
                val s = arr.optString(i)
                if (s.isNotBlank()) add(s)
            }
        }
    }

    @Synchronized
    fun clear(): List<String> {
        prefs.edit().putString("lines", "[]").apply()
        return emptyList()
    }
}
