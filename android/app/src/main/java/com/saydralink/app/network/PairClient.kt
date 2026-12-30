package com.saydralink.app.network

import android.os.Build
import com.saydralink.app.BuildConfig
import com.saydralink.app.data.PairedHost
import com.saydralink.app.data.PairingQrPayload
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject

/**
 * 局域网扫码配对、手动配对与「复用原授权仅更新地址」客户端（HTTPS + TLS 1.3 + 指纹钉扎）。
 */
object PairClient {
    private val JSON_TYPE = "application/json; charset=utf-8".toMediaType()

    fun parseQrPayload(raw: String): Result<PairingQrPayload> = runCatching {
        val obj = JSONObject(raw.trim())
        val version = obj.optInt("v", 0)
        require(version == 1) { "不支持的配对二维码版本：$version" }
        val ipsArr = obj.getJSONArray("ips")
        val ips = buildList {
            for (i in 0 until ipsArr.length()) {
                val ip = ipsArr.optString(i).trim()
                if (ip.isNotEmpty()) add(ip)
            }
        }
        require(ips.isNotEmpty()) { "二维码中缺少电脑局域网地址" }
        val port = obj.getInt("port")
        val fp = obj.getString("fp").trim().lowercase()
        require(fp.length == 64) { "二维码证书指纹无效" }
        val code = obj.getString("code").trim()
        require(code.length == 6) { "二维码配对码无效" }
        val exp = obj.optLong("exp", 0L)
        if (exp > 0 && System.currentTimeMillis() > exp) {
            error("该配对码已过期，请在电脑端点击「刷新」后重新扫码")
        }
        PairingQrPayload(
            version = version,
            serverId = obj.optString("sid", ""),
            ips = ips,
            port = port,
            fingerprint = fp,
            code = code,
            expiresAt = exp,
            pcName = obj.optString("name", "Windows 电脑")
        )
    }

    suspend fun pairByQr(payload: PairingQrPayload): Result<PairedHost> = withContext(Dispatchers.IO) {
        val client = PinnedTlsFactory.buildPinnedClient(payload.fingerprint, readTimeoutSec = 8)
        var lastError: Throwable? = null
        for (ip in payload.ips) {
            val res = runCatching {
                submitPair(client, ip, payload.port, payload.code, payload.fingerprint, payload.ips, payload.serverId)
            }
            if (res.isSuccess) return@withContext res
            lastError = res.exceptionOrNull()
        }
        Result.failure(lastError ?: IllegalStateException("无法连接到局域网电脑，请确认在同一 Wi-Fi 且电脑已开启接收器"))
    }

    suspend fun pairManually(
        hostIp: String,
        port: Int,
        pairCode: String,
        certShortCode: String
    ): Result<PairedHost> = withContext(Dispatchers.IO) {
        runCatching {
            val ip = hostIp.trim()
            require(ip.isNotEmpty()) { "请输入电脑局域网 IP" }
            require(port in 1..65535) { "端口范围应为 1 ~ 65535" }
            val code = pairCode.replace(" ", "").trim()
            require(code.matches(Regex("^\\d{6}$"))) { "配对码应为 6 位数字" }
            val shortClean = certShortCode.replace("-", "").replace(" ", "").uppercase()
            require(shortClean.length == 8) { "请输入电脑端显示的 8 位证书校验短码（例如 A1B2-C3D4）" }

            var capturedFp = ""
            var capturedServerId = ""
            val probeClient = PinnedTlsFactory.buildShortCodeProbeClient(shortClean) { fp ->
                capturedFp = fp
            }

            val certReq = Request.Builder().url("https://$ip:$port/api/v1/cert-info").get().build()
            probeClient.newCall(certReq).execute().use { resp ->
                if (!resp.isSuccessful) error("连接电脑失败（HTTP ${resp.code}）")
                val body = JSONObject(resp.body?.string().orEmpty())
                val reportedFp = body.optString("certFingerprint", "").lowercase()
                capturedServerId = body.optString("serverId", "")
                if (capturedFp.isEmpty() || (reportedFp.isNotEmpty() && reportedFp != capturedFp)) {
                    error("证书指纹一致性校验失败，已中止配对")
                }
            }

            val pinned = PinnedTlsFactory.buildPinnedClient(capturedFp, readTimeoutSec = 8)
            submitPair(pinned, ip, port, code, capturedFp, listOf(ip), capturedServerId)
        }
    }

    /**
     * 手动更新电脑新地址并复用原有授权：
     * 使用既有证书 SHA-256 指纹严格 TLS 钉扎核对新地址上的电脑身份，确认仍是同一台电脑后无需重新扫码。
     */
    suspend fun verifyExistingHostAtNewAddress(
        existing: PairedHost,
        newIp: String,
        newPort: Int
    ): Result<Pair<String, String>> = withContext(Dispatchers.IO) {
        runCatching {
            val ip = newIp.trim()
            require(ip.isNotEmpty()) { "请输入电脑新的局域网 IP" }
            require(newPort in 1..65535) { "端口号无效" }
            val pinned = PinnedTlsFactory.buildPinnedClient(existing.certFingerprint, readTimeoutSec = 6)
            val req = Request.Builder().url("https://$ip:$newPort/api/v1/cert-info").get().build()
            pinned.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) error("目标地址校验失败（HTTP ${resp.code}）")
                val body = JSONObject(resp.body?.string().orEmpty())
                val serverId = body.optString("serverId", existing.serverId)
                val pcName = body.optString("pcName", existing.pcName)
                if (existing.serverId.isNotBlank() && serverId.isNotBlank() && existing.serverId != serverId) {
                    error("该地址上的电脑身份（serverId）与原配对电脑不同，如需连接新电脑请重新扫码配对")
                }
                pcName to serverId
            }
        }
    }

    private fun submitPair(
        client: okhttp3.OkHttpClient,
        ip: String,
        port: Int,
        code: String,
        fingerprint: String,
        allIps: List<String>,
        fallbackServerId: String
    ): PairedHost {
        val deviceName = listOf(Build.MANUFACTURER, Build.MODEL)
            .filter { it.isNotBlank() }
            .distinct()
            .joinToString(" ")
            .ifBlank { "Android 手机" }
        val payload = JSONObject().apply {
            put("code", code)
            put("deviceName", deviceName)
            put("androidVersion", Build.VERSION.RELEASE ?: Build.VERSION.SDK_INT.toString())
            put("appVersion", BuildConfig.VERSION_NAME)
        }
        val req = Request.Builder()
            .url("https://$ip:$port/api/v1/pair")
            .post(payload.toString().toRequestBody(JSON_TYPE))
            .build()

        client.newCall(req).execute().use { resp ->
            val raw = resp.body?.string().orEmpty()
            val json = runCatching { JSONObject(raw) }.getOrNull()
            if (!resp.isSuccessful) {
                val msg = json?.optString("error").takeUnless { it.isNullOrBlank() } ?: "配对失败（HTTP ${resp.code}）"
                error(msg)
            }
            requireNotNull(json) { "服务端响应格式无效" }
            val deviceId = json.getString("deviceId")
            val deviceToken = json.getString("deviceToken")
            val pcName = json.optString("pcName", "Windows 电脑")
            val serverId = json.optString("serverId", fallbackServerId)
            return PairedHost(
                serverId = serverId,
                ips = allIps,
                activeIp = ip,
                port = port,
                certFingerprint = fingerprint,
                deviceId = deviceId,
                deviceToken = deviceToken,
                pcName = pcName
            )
        }
    }
}
