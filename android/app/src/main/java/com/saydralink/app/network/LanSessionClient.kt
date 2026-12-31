package com.saydralink.app.network

import com.saydralink.app.data.AppMode
import com.saydralink.app.data.AudioSessionResult
import com.saydralink.app.data.ConnectionState
import com.saydralink.app.data.DisconnectCategory
import com.saydralink.app.data.PairedHost
import com.saydralink.app.data.PcHelloState
import com.saydralink.app.data.TextSendResult
import com.saydralink.app.data.TransferDirection
import com.saydralink.app.data.TransferKind
import com.saydralink.app.data.TransferRecord
import com.saydralink.app.data.TransferStatus
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.security.cert.CertificateException
import java.util.UUID
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLPeerUnverifiedException

/**
 * 持久化局域网 WSS 长连接客户端（TLS 1.3 + 证书指纹钉扎 + Bearer Token）：
 * - 三模式共用本连接，切换模式不重连、不重新配对。
 * - 精准区分「电脑明确撤销（4003 或 403 + X-Saydra-Auth-Reason: revoked）」「证书身份不匹配」「非明确撤销 401」「普通断线/关接收器」。
 * - 普通断线或临时不可达绝不清空配对，自动退避重连并在局域网内尝试 UDP 同身份发现应对 DHCP 换 IP。
 */
class LanSessionClient(
    private val scope: CoroutineScope,
    private val onDiag: (event: String, detail: String) -> Unit = { _, _ -> },
    private val onAddressDiscovered: (ip: String, port: Int, pcName: String, serverId: String) -> PairedHost? = { _, _, _, _ -> null }
) {
    sealed class AuthSignal {
        data class ExplicitlyRevoked(val reason: String) : AuthSignal()
        data class IdentityChanged(val reason: String) : AuthSignal()
    }

    private val _connectionState = MutableStateFlow<ConnectionState>(ConnectionState.Idle)
    val connectionState: StateFlow<ConnectionState> = _connectionState.asStateFlow()

    private val _authSignals = MutableSharedFlow<AuthSignal>(extraBufferCapacity = 4)
    val authSignals: SharedFlow<AuthSignal> = _authSignals.asSharedFlow()

    private val _helloState = MutableStateFlow(PcHelloState())
    val helloState: StateFlow<PcHelloState> = _helloState.asStateFlow()

    private val _partialCaption = MutableStateFlow("" to "")
    val partialCaption: StateFlow<Pair<String, String>> = _partialCaption.asStateFlow()

    private val _audioRejected = MutableSharedFlow<Pair<String, String>>(extraBufferCapacity = 8)
    val audioRejected: SharedFlow<Pair<String, String>> = _audioRejected.asSharedFlow()

    private val _audioResults = MutableSharedFlow<AudioSessionResult>(extraBufferCapacity = 8)
    val audioResults: SharedFlow<AudioSessionResult> = _audioResults.asSharedFlow()

    private val _textAcks = MutableSharedFlow<TextSendResult>(extraBufferCapacity = 8)
    val textAcks: SharedFlow<TextSendResult> = _textAcks.asSharedFlow()

    data class RemoteTriggerCmd(
        val action: String,
        val triggerId: String = "",
        val reason: String = ""
    )

    private val _remoteTriggers = MutableSharedFlow<RemoteTriggerCmd>(extraBufferCapacity = 16)
    val remoteTriggers: SharedFlow<RemoteTriggerCmd> = _remoteTriggers.asSharedFlow()

    private val _disconnectedEvents = MutableSharedFlow<Pair<DisconnectCategory, String>>(extraBufferCapacity = 8)
    val disconnectedEvents: SharedFlow<Pair<DisconnectCategory, String>> = _disconnectedEvents.asSharedFlow()

    private val _incomingTransfers = MutableSharedFlow<TransferRecord>(extraBufferCapacity = 32)
    val incomingTransfers: SharedFlow<TransferRecord> = _incomingTransfers.asSharedFlow()

    private val _transferAcks = MutableSharedFlow<Triple<String, String, String?>>(extraBufferCapacity = 32)
    val transferAcks: SharedFlow<Triple<String, String, String?>> = _transferAcks.asSharedFlow()

    private val _dictSyncIncoming = MutableSharedFlow<String>(extraBufferCapacity = 8)
    val dictSyncIncoming: SharedFlow<String> = _dictSyncIncoming.asSharedFlow()

    @Volatile private var host: PairedHost? = null
    @Volatile private var client: OkHttpClient? = null
    @Volatile private var webSocket: WebSocket? = null
    @Volatile private var manualDisconnect = false
    @Volatile private var currentMode: AppMode = AppMode.MIC
    private var reconnectJob: Job? = null
    private var reconnectAttempt = 0

    fun isConnected(): Boolean = _connectionState.value is ConnectionState.Connected && webSocket != null

    fun connect(target: PairedHost, reasonTag: String = "connect") {
        disconnectInternal(clearHost = false, markManual = false)
        host = target
        manualDisconnect = false
        reconnectAttempt = 0
        client = PinnedTlsFactory.buildPinnedClient(target.certFingerprint, readTimeoutSec = 0)
        onDiag("ws_connect", "tag=$reasonTag host=${target.activeIp}:${target.port}")
        openSocket(target)
    }

    /**
     * 供 App 回前台（ON_START）或 Wi-Fi 恢复时调用：若当前未连接则立刻尝试重连（只恢复连接，绝不自动开麦）。
     */
    fun reconnectIfNeeded(target: PairedHost, reasonTag: String) {
        if (isConnected()) return
        if (webSocket != null && _connectionState.value is ConnectionState.Connecting) return
        connect(target, reasonTag)
    }

    fun disconnect(clearHost: Boolean = true) {
        disconnectInternal(clearHost = clearHost, markManual = true)
    }

    private fun disconnectInternal(clearHost: Boolean, markManual: Boolean) {
        if (markManual) manualDisconnect = true
        reconnectJob?.cancel()
        reconnectJob = null
        val ws = webSocket
        webSocket = null
        ws?.close(1000, "CLIENT_DISCONNECT")
        if (clearHost) {
            host = null
            _connectionState.value = ConnectionState.Idle
        }
    }

    /**
     * 主动在局域网广播寻找同一台已配对电脑（按证书 SHA-256 指纹核验，应对 DHCP 换 IP）。
     */
    suspend fun discoverAndReconnect(target: PairedHost): Boolean {
        _connectionState.value = ConnectionState.Discovering(target.pcName)
        onDiag("udp_discover", "pc=${target.pcName}")
        val found = LanDiscoveryClient.discoverSamePc(target)
        if (found != null) {
            onDiag("udp_found", "newAddr=${found.ip}:${found.port}")
            val updated = onAddressDiscovered(found.ip, found.port, found.pcName, found.serverId)
                ?: target.copy(activeIp = found.ip, port = found.port, ips = (listOf(found.ip) + target.ips).distinct())
            connect(updated, "udp_discovered")
            return true
        }
        onDiag("udp_miss", "pc=${target.pcName}")
        return false
    }

    private fun openSocket(target: PairedHost) {
        val ok = client ?: return
        val ip = if (reconnectAttempt == 0) {
            target.activeIp
        } else {
            target.ips.getOrElse(reconnectAttempt % target.ips.size) { target.activeIp }
        }
        _connectionState.value = ConnectionState.Connecting("$ip:${target.port}", reconnectAttempt)
        val request = Request.Builder()
            .url("wss://$ip:${target.port}/ws/v1")
            .header("Authorization", "Bearer ${target.deviceToken}")
            .header("X-Device-Id", target.deviceId)
            .build()

        webSocket = ok.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(ws: WebSocket, response: Response) {
                if (webSocket !== ws) return
                reconnectAttempt = 0
                onDiag("ws_open", "addr=$ip:${target.port}")
                _connectionState.value = ConnectionState.Connected(target.pcName, ip, target.port)
                sendModeState(currentMode)
            }

            override fun onMessage(ws: WebSocket, text: String) {
                if (webSocket !== ws) return
                handleMessage(text)
            }

            override fun onClosing(ws: WebSocket, code: Int, reason: String) {
                ws.close(code, reason)
            }

            override fun onClosed(ws: WebSocket, code: Int, reason: String) {
                if (webSocket !== ws) return
                webSocket = null
                if (code == 4003) {
                    manualDisconnect = true
                    onDiag("ws_revoked", "code=4003 reason=$reason")
                    _connectionState.value = ConnectionState.Disconnected(
                        DisconnectCategory.REVOKED,
                        "电脑端已主动撤销本机授权",
                        0
                    )
                    _authSignals.tryEmit(AuthSignal.ExplicitlyRevoked("该手机授权已被电脑端主动撤销，请重新配对"))
                    _disconnectedEvents.tryEmit(DisconnectCategory.REVOKED to "设备授权已被电脑撤销")
                    return
                }
                if (code == 4001 || code == 4002) {
                    // 修复 4001/4002 互踢重连死循环：被同设备新连接或旧版单连接服务端替换时不自动高频抢连，保留配对等待用户手动或回前台恢复
                    onDiag("ws_replaced", "code=$code reason=$reason")
                    val msg = "当前连接已被新会话接管（保留原配对，点击「重新连接」即可恢复）"
                    _connectionState.value = ConnectionState.Disconnected(DisconnectCategory.REPLACED_BY_PEER, msg, 0)
                    _disconnectedEvents.tryEmit(DisconnectCategory.REPLACED_BY_PEER to msg)
                    return
                }
                if (!manualDisconnect) {
                    val category = if (code == 1001) DisconnectCategory.CLOSED_BY_SERVER else DisconnectCategory.NETWORK_LOST
                    val msg = if (code == 1001) "电脑端已停止局域网接收器（保留原配对）" else reason.ifBlank { "连接已关闭（$code）" }
                    onDiag("ws_closed", "cat=${category.name} code=$code")
                    _connectionState.value = ConnectionState.Disconnected(category, msg, reconnectAttempt + 1)
                    _disconnectedEvents.tryEmit(category to msg)
                    scheduleReconnect()
                }
            }

            override fun onFailure(ws: WebSocket, t: Throwable, response: Response?) {
                if (webSocket !== ws) return
                webSocket = null
                val httpCode = response?.code
                val authReason = response?.header("X-Saydra-Auth-Reason").orEmpty()
                val remoteServerId = response?.header("X-Saydra-Server-Id").orEmpty()

                // 1. 仅当电脑明确返回「已撤销」标记（HTTP 403 + X-Saydra-Auth-Reason: revoked）时才认定为撤销！
                if ((httpCode == 403 || httpCode == 401) && authReason.equals("revoked", ignoreCase = true)) {
                    manualDisconnect = true
                    onDiag("auth_revoked", "http=$httpCode header=revoked")
                    _connectionState.value = ConnectionState.Disconnected(
                        DisconnectCategory.REVOKED,
                        "电脑端已明确撤销本机授权",
                        0
                    )
                    _authSignals.tryEmit(AuthSignal.ExplicitlyRevoked("电脑端已明确撤销该手机授权，请重新配对"))
                    _disconnectedEvents.tryEmit(DisconnectCategory.REVOKED to "电脑已明确撤销授权")
                    return
                }

                // 2. 证书指纹不匹配：绝不默默当作已撤销清空，先记录身份变化并留在重连界面触发同身份发现
                if (isCertificateError(t)) {
                    onDiag("cert_mismatch", "addr=$ip:${target.port} err=${t.javaClass.simpleName}")
                    val msg = "目标地址 $ip:${target.port} 的证书与已配对电脑不一致（可能 DHCP 换了 IP 或电脑重装）"
                    _connectionState.value = ConnectionState.Disconnected(DisconnectCategory.CERT_MISMATCH, msg, reconnectAttempt + 1)
                    _authSignals.tryEmit(AuthSignal.IdentityChanged(msg))
                    _disconnectedEvents.tryEmit(DisconnectCategory.CERT_MISMATCH to msg)
                    scheduleReconnect(tryDiscoveryFirst = true)
                    return
                }

                // 3. 非明确撤销的 HTTP 401（例如电脑换了新数据目录或未知原因）：绝不自动清空本地配对！
                if (httpCode == 401) {
                    val serverChanged = target.serverId.isNotBlank() && remoteServerId.isNotBlank() && target.serverId != remoteServerId
                    onDiag("auth_401_non_revoked", "reason=$authReason serverChanged=$serverChanged")
                    val msg = if (serverChanged) {
                        "目标地址上的电脑身份已更新，需确认是否重新配对（未自动清空本地记录）"
                    } else {
                        "电脑拒绝了当前凭据（reason=${authReason.ifBlank { "unknown" }}，未自动清空配对；若电脑已更换数据目录请点击重新配对）"
                    }
                    _connectionState.value = ConnectionState.Disconnected(DisconnectCategory.AUTH_REJECTED_NON_REVOKED, msg, 0)
                    if (serverChanged) {
                        _authSignals.tryEmit(AuthSignal.IdentityChanged(msg))
                    }
                    _disconnectedEvents.tryEmit(DisconnectCategory.AUTH_REJECTED_NON_REVOKED to msg)
                    // 401 非网络抖动，不高频死循环刷服务端，留给用户点「重新连接」或「重新配对」
                    return
                }

                // 4. 普通断网 / 电脑关闭接收器 / 超时：完整保留已配对电脑与凭据，自动退避重连 + DHCP 同身份发现
                if (!manualDisconnect) {
                    val category = classifyFailure(t)
                    val msg = when (category) {
                        DisconnectCategory.SERVER_UNREACHABLE -> "无法连接到 ${target.pcName}（电脑接收器可能已暂停或地址变化，保留原配对）"
                        DisconnectCategory.TIMEOUT -> "连接 ${target.pcName} 超时（保留原配对，正在重试）"
                        else -> "${category.label}：${t.message ?: t.javaClass.simpleName}"
                    }
                    onDiag("ws_fail", "cat=${category.name} attempt=$reconnectAttempt err=${t.javaClass.simpleName}")
                    _connectionState.value = ConnectionState.Disconnected(category, msg, reconnectAttempt + 1)
                    _disconnectedEvents.tryEmit(category to msg)
                    scheduleReconnect(tryDiscoveryFirst = reconnectAttempt >= 1)
                }
            }
        })
    }

    private fun scheduleReconnect(tryDiscoveryFirst: Boolean = false) {
        val target = host ?: return
        if (manualDisconnect) return
        reconnectJob?.cancel()
        val delayMs = (1000L shl reconnectAttempt.coerceAtMost(3)).coerceAtMost(8000L)
        reconnectAttempt++
        reconnectJob = scope.launch {
            delay(delayMs)
            if (manualDisconnect || host == null || webSocket != null) return@launch
            val cur = host ?: return@launch
            if (tryDiscoveryFirst && reconnectAttempt % 2 == 0) {
                val found = discoverAndReconnect(cur)
                if (found) return@launch
            }
            if (!manualDisconnect && host != null && webSocket == null) {
                openSocket(host!!)
            }
        }
    }

    private fun isCertificateError(t: Throwable): Boolean {
        var cur: Throwable? = t
        while (cur != null) {
            if (cur is CertificateException || cur is SSLPeerUnverifiedException) return true
            if (cur is SSLHandshakeException && cur.message?.contains("指纹", ignoreCase = true) == true) return true
            cur = cur.cause
        }
        return false
    }

    private fun classifyFailure(t: Throwable): DisconnectCategory = when (t) {
        is SocketTimeoutException -> DisconnectCategory.TIMEOUT
        is ConnectException, is NoRouteToHostException, is UnknownHostException -> DisconnectCategory.SERVER_UNREACHABLE
        else -> DisconnectCategory.NETWORK_LOST
    }

    private fun handleMessage(raw: String) {
        val json = runCatching { JSONObject(raw) }.getOrNull() ?: return
        when (json.optString("type")) {
            "hello" -> {
                _helloState.value = PcHelloState(
                    serverId = json.optString("serverId", host?.serverId ?: ""),
                    pcName = json.optString("pcName", host?.pcName ?: "Windows 电脑"),
                    micSelected = json.optBoolean("micSelected", true),
                    asrEngine = json.optString("asrEngine", "local"),
                    muteWhileDictating = json.optBoolean("muteWhileDictating", false),
                    virtualMicReady = json.optBoolean("virtualMicReady", false),
                    virtualMicSinkLabel = json.optString("virtualMicSinkLabel", ""),
                    virtualMicInputLabel = json.optString("virtualMicInputLabel", ""),
                    refineReady = json.optBoolean("refineReady", false),
                    refineModelLabel = json.optString("refineModelLabel", ""),
                    transferSupported = json.optBoolean("transferSupported", false),
                    clipboardSyncEnabled = json.optBoolean("clipboardSyncEnabled", false),
                    multiDeviceSupported = json.optBoolean("multiDeviceSupported", false),
                    usbDirectSupported = json.optBoolean("usbDirectSupported", false),
                    ocrSupported = json.optBoolean("ocrSupported", false),
                    ocrReady = json.optBoolean("ocrReady", false)
                )
            }
            "audio.rejected" -> {
                _audioRejected.tryEmit(json.optString("sessionId") to json.optString("reason", "电脑拒绝录音"))
            }
            "caption.partial" -> {
                _partialCaption.value = json.optString("settled") to json.optString("tail")
            }
            "audio.result" -> {
                val timings = json.optJSONObject("timings")
                val firstMs = if (timings != null && !timings.isNull("firstCaptionMs")) timings.optLong("firstCaptionMs") else null
                val stopMs = if (timings != null && !timings.isNull("stopToFinalMs")) timings.optLong("stopToFinalMs") else null
                _audioResults.tryEmit(
                    AudioSessionResult(
                        sessionId = json.optString("sessionId"),
                        purpose = json.optString("purpose", "dictate"),
                        status = json.optString("status"),
                        text = if (json.isNull("text")) null else json.optString("text"),
                        refined = json.optBoolean("refined", false),
                        refineFallback = if (json.isNull("refineFallback")) null else json.optString("refineFallback").ifBlank { null },
                        reason = if (json.isNull("reason")) null else json.optString("reason"),
                        firstCaptionMs = firstMs,
                        stopToFinalMs = stopMs
                    )
                )
            }
            "text.ack" -> {
                _textAcks.tryEmit(
                    TextSendResult(
                        msgId = json.optString("msgId"),
                        status = json.optString("status"),
                        text = if (json.isNull("text")) null else json.optString("text"),
                        refined = json.optBoolean("refined", false),
                        refineFallback = if (json.isNull("refineFallback")) null else json.optString("refineFallback").ifBlank { null },
                        reason = if (json.isNull("reason")) null else json.optString("reason")
                    )
                )
            }
            "remote.trigger" -> {
                val action = json.optString("action")
                val triggerId = json.optString("triggerId", "")
                val reason = json.optString("reason", "")
                if (action.isNotBlank()) _remoteTriggers.tryEmit(RemoteTriggerCmd(action, triggerId, reason))
            }
            "transfer.item" -> {
                val it = json.optJSONObject("item") ?: return
                val kind = when (it.optString("kind")) {
                    "text" -> TransferKind.TEXT
                    "image" -> TransferKind.IMAGE
                    else -> TransferKind.FILE
                }
                val rec = TransferRecord(
                    id = it.optString("id"),
                    direction = TransferDirection.PC_TO_PHONE,
                    kind = kind,
                    status = if (kind == TransferKind.TEXT) TransferStatus.DONE else TransferStatus.PENDING,
                    createdAt = it.optLong("createdAt", System.currentTimeMillis()),
                    text = if (it.has("text") && !it.isNull("text")) it.optString("text") else null,
                    fileName = it.optString("fileName").takeIf { s -> s.isNotBlank() },
                    mimeType = it.optString("mimeType").takeIf { s -> s.isNotBlank() },
                    size = it.optLong("size", 0L),
                    transferredBytes = if (kind == TransferKind.TEXT) it.optLong("size", 0L) else 0L,
                    downloadPath = it.optString("downloadPath").takeIf { s -> s.isNotBlank() },
                    previewDataUrl = it.optString("previewDataUrl").takeIf { s -> s.isNotBlank() },
                    source = it.optString("source", "clipboard")
                )
                if (rec.id.isNotBlank()) _incomingTransfers.tryEmit(rec)
            }
            "transfer.ack" -> {
                val id = json.optString("id")
                val status = json.optString("status")
                val error = if (json.isNull("error")) null else json.optString("error").takeIf { s -> s.isNotBlank() }
                if (id.isNotBlank()) _transferAcks.tryEmit(Triple(id, status, error))
            }
            "dict.sync" -> {
                val arr = json.optJSONArray("rules")
                if (arr != null) _dictSyncIncoming.tryEmit(arr.toString())
            }
        }
    }

    fun clearPartialCaption() {
        _partialCaption.value = "" to ""
    }

    fun sendModeState(mode: AppMode): Boolean {
        currentMode = mode
        val ws = webSocket ?: return false
        val obj = JSONObject().apply {
            put("type", "mode.state")
            put("mode", mode.wireValue)
        }
        return ws.send(obj.toString())
    }

    fun sendAudioStart(
        sessionId: UUID,
        purpose: String = "dictate",
        refine: String = "raw",
        triggerId: String? = null,
        sampleRate: Int = AudioFrameCodec.SAMPLE_RATE,
        frameMs: Int = AudioFrameCodec.FRAME_MS,
        useAdpcm: Boolean = false,
        enableAec: Boolean = false,
        enableNs: Boolean = false,
        enableAgc: Boolean = false
    ): Boolean {
        val ws = webSocket ?: return false
        if (purpose == "dictate") clearPartialCaption()
        val obj = JSONObject().apply {
            put("type", "audio.start")
            put("sessionId", sessionId.toString())
            if (!triggerId.isNullOrBlank()) put("triggerId", triggerId)
            put("purpose", purpose)
            if (purpose == "dictate") put("refine", refine)
            put("encoding", if (useAdpcm) "ima_adpcm" else "pcm_s16le")
            put("sampleRate", sampleRate)
            put("channels", AudioFrameCodec.CHANNELS)
            put("frameMs", frameMs)
            put(
                "dsp",
                JSONObject().apply {
                    put("aec", enableAec)
                    put("ns", enableNs)
                    put("agc", enableAgc)
                }
            )
            put("startedAt", System.currentTimeMillis())
        }
        return ws.send(obj.toString())
    }

    fun sendRemoteAck(
        triggerId: String,
        action: String,
        ok: Boolean,
        reason: String = if (ok) "ok" else "error",
        detail: String = ""
    ): Boolean {
        val ws = webSocket ?: return false
        val obj = JSONObject().apply {
            put("type", "remote.ack")
            put("triggerId", triggerId)
            put("action", action)
            put("ok", ok)
            put("reason", reason)
            put("detail", detail)
        }
        return ws.send(obj.toString())
    }

    fun sendAudioFrame(
        sessionId: UUID,
        seq: Int,
        pcmBytes: ByteArray,
        length: Int,
        useAdpcm: Boolean = false
    ): Boolean {
        val ws = webSocket ?: return false
        val packet = AudioFrameCodec.encodeFrame(sessionId, seq, pcmBytes, length, useAdpcm = useAdpcm)
        return ws.send(packet.toByteString(0, packet.size))
    }

    fun sendAudioEnd(sessionId: UUID, totalFrames: Int, totalSamples: Long, refine: String? = null): Boolean {
        val ws = webSocket ?: return false
        val obj = JSONObject().apply {
            put("type", "audio.end")
            put("sessionId", sessionId.toString())
            if (refine != null) put("refine", refine)
            put("totalFrames", totalFrames)
            put("totalSamples", totalSamples)
            put("clientStoppedAt", System.currentTimeMillis())
        }
        return ws.send(obj.toString())
    }

    fun sendAudioCancel(sessionId: UUID, reason: String): Boolean {
        val ws = webSocket ?: return false
        clearPartialCaption()
        val obj = JSONObject().apply {
            put("type", "audio.cancel")
            put("sessionId", sessionId.toString())
            put("reason", reason)
        }
        return ws.send(obj.toString())
    }

    fun sendText(msgId: String, text: String, refine: String = "raw"): Boolean {
        val ws = webSocket ?: return false
        val obj = JSONObject().apply {
            put("type", "text.send")
            put("msgId", msgId)
            put("text", text)
            put("refine", refine)
            put("createdAt", System.currentTimeMillis())
        }
        return ws.send(obj.toString())
    }

    fun sendTransferText(id: String, text: String, source: String = "clipboard"): Boolean {
        val ws = webSocket ?: return false
        val obj = JSONObject().apply {
            put("type", "transfer.text")
            put("id", id)
            put("text", text)
            put("source", source)
            put("createdAt", System.currentTimeMillis())
        }
        return ws.send(obj.toString())
    }

    fun sendTransferProgress(
        id: String,
        status: TransferStatus,
        transferredBytes: Long,
        totalBytes: Long,
        error: String? = null
    ): Boolean {
        val ws = webSocket ?: return false
        val obj = JSONObject().apply {
            put("type", "transfer.progress")
            put("id", id)
            put("status", status.wireValue)
            put("transferredBytes", transferredBytes)
            put("totalBytes", totalBytes)
            if (!error.isNullOrBlank()) put("error", error)
        }
        return ws.send(obj.toString())
    }
}
