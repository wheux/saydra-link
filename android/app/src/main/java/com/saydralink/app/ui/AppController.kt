package com.saydralink.app.ui

import android.content.Context
import com.saydralink.app.audio.MicStreamRecorder
import com.saydralink.app.data.AppMode
import com.saydralink.app.data.AudioSessionResult
import com.saydralink.app.data.ConnectionState
import com.saydralink.app.data.DiagLogStore
import com.saydralink.app.data.DraftStore
import com.saydralink.app.data.PairedAuthState
import com.saydralink.app.data.PairedHost
import com.saydralink.app.data.PairingStore
import com.saydralink.app.data.PcHelloState
import com.saydralink.app.data.RefineMode
import com.saydralink.app.network.LanSessionClient
import com.saydralink.app.network.NetworkMonitor
import com.saydralink.app.network.PairClient
import com.saydralink.app.service.SystemMicForegroundService
import com.saydralink.app.speech.SystemSpeechInput
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import java.util.UUID

data class AppUiState(
    val mode: AppMode = AppMode.MIC,
    // 状态一：已授权电脑（与连接、录音严格解耦）
    val authState: PairedAuthState = PairedAuthState.Unpaired,
    val storageWarning: String? = null,
    // 状态二：当前网络连接
    val connectionState: ConnectionState = ConnectionState.Idle,
    val pcHello: PcHelloState = PcHelloState(),
    // 弹窗控制
    val showPairingDialog: Boolean = false,
    val pairingBusy: Boolean = false,
    val pairingError: String? = null,
    val showUpdateAddrDialog: Boolean = false,
    val updateAddrBusy: Boolean = false,
    val updateAddrError: String? = null,
    val showDiagDialog: Boolean = false,
    val diagLines: List<String> = emptyList(),
    // 状态三A：模式一 · 手机麦克风（Saydra 听写）
    val micRefineMode: RefineMode = RefineMode.RAW, // 默认原样输出
    val micRecording: Boolean = false,
    val micStarting: Boolean = false,
    val micWaitingResult: Boolean = false,
    val micLevel: Float = 0f,
    val partialSettled: String = "",
    val partialTail: String = "",
    val lastMicResult: AudioSessionResult? = null,
    val micBanner: String? = null,
    // 状态三B：模式二 · 电脑通用麦克风（供游戏 / Discord / 会议软件使用）
    val sysMicStreaming: Boolean = false,
    val sysMicMuted: Boolean = false,
    val sysMicLevel: Float = 0f,
    val sysMicBanner: String? = null,
    // 状态三C：模式三 · 传文字
    val textRefineMode: RefineMode = RefineMode.RAW, // 默认原样输出
    val draftText: String = "",
    val draftMsgId: String = "",
    val speechAvailable: Boolean = true,
    val speechAvailabilityHint: String = "",
    val speechListening: Boolean = false,
    val speechPartial: String = "",
    val textSending: Boolean = false,
    val textBanner: String? = null,
    // 权限提示
    val micPermissionDeniedHint: String? = null
) {
    val pairedHost: PairedHost?
        get() = when (authState) {
            is PairedAuthState.Authorized -> authState.host
            is PairedAuthState.ExplicitlyRevoked -> authState.host
            is PairedAuthState.IdentityChanged -> authState.host
            PairedAuthState.Unpaired -> null
        }
}

/**
 * 三模式统一状态控制器：
 * - 严格分离「已授权电脑」「当前网络连接」「当前采集」三类状态。
 * - 停止录音、切后台、锁屏、退出重开、临时断网或电脑关闭接收器，均保留已配对电脑与未发草稿。
 * - 手机重开、回前台、Wi-Fi 恢复时自动重连（仅恢复连接，绝不自动开麦）。
 */
class AppController(context: Context) {
    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val pairingStore = PairingStore(appContext)
    private val draftStore = DraftStore(appContext)
    private val diagStore = DiagLogStore(appContext)
    private val recorder = MicStreamRecorder()
    private val speech = SystemSpeechInput(appContext)

    private val _state = MutableStateFlow(AppUiState())
    val state: StateFlow<AppUiState> = _state.asStateFlow()

    private val lan = LanSessionClient(
        scope = scope,
        onDiag = { ev, detail -> logDiag(ev, detail) },
        onAddressDiscovered = { ip, port, pcName, serverId ->
            val updated = pairingStore.updateAddress(ip, port, pcName, serverId)
            if (updated != null) {
                _state.update { it.copy(authState = PairedAuthState.Authorized(updated)) }
            }
            updated
        }
    )

    private val networkMonitor = NetworkMonitor(
        context = appContext,
        onWifiAvailable = {
            scope.launch {
                logDiag("wifi_available", "trigger_reconnect")
                autoReconnectIfAuthorized("wifi_available")
            }
        },
        onWifiLost = {
            scope.launch {
                logDiag("wifi_lost", "")
            }
        }
    )

    @Volatile private var activeAudioSessionId: UUID? = null
    @Volatile private var activeAudioPurpose: String? = null
    @Volatile private var pendingTextMsgId: String? = null

    var onRemoteStartRequested: (() -> Unit)? = null

    init {
        val loaded = pairingStore.loadDetailed()
        val savedHost = loaded.host
        val savedDraft = draftStore.load()
        val speechAvail = speech.checkAvailability()
        val initialLogs = diagStore.append(
            "app_start",
            if (savedHost != null) "paired=${savedHost.pcName}(${savedHost.activeIp}:${savedHost.port})" else "unpaired"
        )

        val initialAuth = if (savedHost != null) PairedAuthState.Authorized(savedHost) else PairedAuthState.Unpaired
        _state.update {
            it.copy(
                authState = initialAuth,
                storageWarning = loaded.storageError,
                diagLines = initialLogs,
                draftText = savedDraft.text,
                draftMsgId = savedDraft.msgId,
                speechAvailable = speechAvail.available,
                speechAvailabilityHint = if (speechAvail.available) "" else speechAvail.detail,
                // 仅当真正未配对且无存储读取异常时才默认打开配对弹窗
                showPairingDialog = savedHost == null && loaded.storageError == null
            )
        }

        SystemMicForegroundService.onStopFromNotification = {
            scope.launch { stopSystemMic("notification_stop") }
        }

        observeLanEvents()
        networkMonitor.start()
        if (savedHost != null) {
            lan.connect(savedHost, "app_start")
        }
    }

    private fun logDiag(event: String, detail: String = "") {
        val updated = diagStore.append(event, detail)
        _state.update { it.copy(diagLines = updated) }
    }

    private fun observeLanEvents() {
        scope.launch {
            lan.connectionState.collect { conn ->
                _state.update { it.copy(connectionState = conn) }
            }
        }
        scope.launch {
            lan.authSignals.collect { sig ->
                when (sig) {
                    is LanSessionClient.AuthSignal.ExplicitlyRevoked -> {
                        val host = _state.value.pairedHost
                        // 仅在收到电脑明确撤销信号时清理旧凭据，避免旧凭据残留
                        pairingStore.clear()
                        stopAnyAudioCaptureLocally("revoked")
                        _state.update {
                            it.copy(
                                authState = if (host != null) {
                                    PairedAuthState.ExplicitlyRevoked(host, sig.reason)
                                } else {
                                    PairedAuthState.Unpaired
                                },
                                showPairingDialog = true,
                                pairingError = sig.reason
                            )
                        }
                    }
                    is LanSessionClient.AuthSignal.IdentityChanged -> {
                        val host = _state.value.pairedHost
                        // 电脑身份/证书变化时不自动静默清除，留在主界面让用户选择「搜原电脑」「改地址」或「重新配对」
                        if (host != null) {
                            _state.update {
                                it.copy(authState = PairedAuthState.IdentityChanged(host, sig.reason))
                            }
                        }
                    }
                }
            }
        }
        scope.launch {
            lan.helloState.collect { hello ->
                val curAuth = _state.value.authState
                if (curAuth is PairedAuthState.Authorized && hello.serverId.isNotBlank() && curAuth.host.serverId.isBlank()) {
                    val patched = curAuth.host.copy(serverId = hello.serverId, pcName = hello.pcName.ifBlank { curAuth.host.pcName })
                    pairingStore.save(patched)
                    _state.update { it.copy(authState = PairedAuthState.Authorized(patched), pcHello = hello) }
                } else {
                    _state.update { it.copy(pcHello = hello) }
                }
            }
        }
        scope.launch {
            lan.partialCaption.collect { (settled, tail) ->
                _state.update { it.copy(partialSettled = settled, partialTail = tail) }
            }
        }
        scope.launch {
            lan.audioRejected.collect { (sid, reason) ->
                if (activeAudioSessionId?.toString() == sid) {
                    val wasSysMic = activeAudioPurpose == "system_mic"
                    stopAnyAudioCaptureLocally("rejected")
                    if (wasSysMic) {
                        _state.update { it.copy(sysMicBanner = "电脑拒绝启动通用麦克风：$reason") }
                    } else {
                        _state.update { it.copy(micBanner = "电脑拒绝开始录音：$reason") }
                    }
                }
            }
        }
        scope.launch {
            lan.audioResults.collect { res ->
                if (res.purpose == "system_mic") {
                    _state.update {
                        it.copy(
                            sysMicStreaming = false,
                            sysMicLevel = 0f,
                            sysMicBanner = "电脑通用麦克风已停止，电脑端已恢复静音"
                        )
                    }
                    return@collect
                }
                val refineTag = when {
                    res.refined -> "（AI 已润色）"
                    !res.refineFallback.isNullOrBlank() -> "（${res.refineFallback}）"
                    else -> ""
                }
                val banner = when (res.status) {
                    "pasted" -> "已写入电脑输入框$refineTag${formatTimings(res)}"
                    "manual_copy" -> {
                        val why = when (res.reason) {
                            "no_captured_target" -> "录音开始时未锁定输入框"
                            "unverifiable_target" -> "无法确认仍是原输入框"
                            "focus_changed" -> "目标输入框已切换"
                            else -> "当前焦点不可编辑"
                        }
                        "电脑未自动粘贴（$why），已在电脑端显示结果供手动复制$refineTag"
                    }
                    "empty" -> "未检测到有效语音"
                    "cancelled" -> "录音已取消，未写入电脑"
                    "aborted" -> "连接中断，录音已中止"
                    else -> "识别失败：${res.reason ?: "未知错误"}"
                }
                _state.update {
                    it.copy(
                        micWaitingResult = false,
                        lastMicResult = res,
                        micBanner = banner
                    )
                }
            }
        }
        scope.launch {
            lan.textAcks.collect { ack ->
                if (pendingTextMsgId == ack.msgId) {
                    pendingTextMsgId = null
                    when (ack.status) {
                        "pasted" -> {
                            draftStore.clear()
                            val fresh = draftStore.load()
                            val suffix = when {
                                ack.refined -> "（经 AI 润色后已写入，未发音频、未回车）"
                                !ack.refineFallback.isNullOrBlank() -> "（${ack.refineFallback}）"
                                else -> "（原样逐字写入，未发音频、未回车）"
                            }
                            _state.update {
                                it.copy(
                                    textSending = false,
                                    draftText = fresh.text,
                                    draftMsgId = fresh.msgId,
                                    textBanner = "文字已发送到电脑当前输入框$suffix"
                                )
                            }
                        }
                        "manual_copy" -> {
                            draftStore.clear()
                            val fresh = draftStore.load()
                            val suffix = when {
                                ack.refined -> "（已 AI 润色）"
                                !ack.refineFallback.isNullOrBlank() -> "（${ack.refineFallback}）"
                                else -> ""
                            }
                            _state.update {
                                it.copy(
                                    textSending = false,
                                    draftText = fresh.text,
                                    draftMsgId = fresh.msgId,
                                    textBanner = "电脑当前焦点不可编辑，已在电脑端显示全文供手动复制$suffix"
                                )
                            }
                        }
                        else -> {
                            _state.update {
                                it.copy(
                                    textSending = false,
                                    textBanner = "发送失败（已保留草稿）：${ack.reason ?: ack.status}"
                                )
                            }
                        }
                    }
                }
            }
        }
        scope.launch {
            lan.disconnectedEvents.collect { (cat, reason) ->
                if (recorder.isRecording || activeAudioSessionId != null) {
                    val wasSysMic = activeAudioPurpose == "system_mic"
                    stopAnyAudioCaptureLocally("disconnected")
                    if (wasSysMic) {
                        _state.update {
                            it.copy(sysMicBanner = "连接断开（${cat.label}），已释放手机麦克风并清空电脑端缓冲")
                        }
                    } else {
                        _state.update {
                            it.copy(micBanner = "与电脑连接断开（$reason），已立即释放麦克风且未粘贴")
                        }
                    }
                }
                if (_state.value.textSending) {
                    pendingTextMsgId = null
                    _state.update {
                        it.copy(
                            textSending = false,
                            textBanner = "连接已断开，草稿已保留；重连后可安全重试（不会重复粘贴）"
                        )
                    }
                }
            }
        }
        scope.launch {
            lan.remoteTriggers.collect { action ->
                when (action) {
                    "start" -> {
                        if (_state.value.mode == AppMode.MIC && !_state.value.micRecording && !_state.value.micStarting) {
                            onRemoteStartRequested?.invoke()
                        }
                    }
                    "stop" -> {
                        if (_state.value.micRecording) stopMicRecording()
                    }
                    "cancel" -> {
                        if (_state.value.micRecording || _state.value.micStarting) cancelMicRecording("pc_cancel")
                    }
                }
            }
        }
    }

    // ---------- 生命周期与自动重连（只恢复连接，绝不自动开麦，绝不清空配对与草稿） ----------

    fun onAppForegrounded() {
        logDiag("app_foreground", "mode=${_state.value.mode.wireValue}")
        autoReconnectIfAuthorized("foreground_resume")
    }

    fun onAppBackgrounded() {
        logDiag("app_background", "mode=${_state.value.mode.wireValue} sysMic=${_state.value.sysMicStreaming}")
        // Saydra 听写模式首版限定前台：退后台自动取消听写并释放麦克风
        if (_state.value.micRecording || _state.value.micStarting) {
            cancelMicRecording("app_background")
            _state.update { it.copy(micBanner = "应用已切到后台，已自动取消 Saydra 听写并释放麦克风") }
        }
        if (_state.value.speechListening) {
            stopSystemSpeech()
        }
        // 注意：电脑通用麦克风模式使用 Android 前台服务 + 常驻可见通知，允许锁屏与后台持续供音，用户可通过通知栏随时停止。
    }

    private fun autoReconnectIfAuthorized(tag: String) {
        val auth = _state.value.authState
        if (auth is PairedAuthState.Authorized) {
            lan.reconnectIfNeeded(auth.host, tag)
        }
    }

    // ---------- 配对、重连、DHCP 局域网发现、手动更新地址与诊断日志 ----------

    fun openPairingDialog() {
        _state.update { it.copy(showPairingDialog = true, pairingError = null) }
    }

    fun closePairingDialog() {
        _state.update { it.copy(showPairingDialog = false, pairingError = null) }
    }

    fun openUpdateAddrDialog() {
        _state.update { it.copy(showUpdateAddrDialog = true, updateAddrError = null) }
    }

    fun closeUpdateAddrDialog() {
        _state.update { it.copy(showUpdateAddrDialog = false, updateAddrError = null) }
    }

    fun openDiagDialog() {
        _state.update { it.copy(showDiagDialog = true, diagLines = diagStore.readAll()) }
    }

    fun closeDiagDialog() {
        _state.update { it.copy(showDiagDialog = false) }
    }

    fun clearDiagLogs() {
        _state.update { it.copy(diagLines = diagStore.clear()) }
    }

    fun pairWithQrRaw(raw: String) {
        scope.launch {
            _state.update { it.copy(pairingBusy = true, pairingError = null) }
            val parsed = PairClient.parseQrPayload(raw)
            if (parsed.isFailure) {
                _state.update {
                    it.copy(pairingBusy = false, pairingError = parsed.exceptionOrNull()?.message ?: "二维码格式无效")
                }
                return@launch
            }
            val res = PairClient.pairByQr(parsed.getOrThrow())
            handlePairResult(res, "qr_pair")
        }
    }

    fun pairManually(ip: String, portStr: String, code: String, certShortCode: String) {
        val port = portStr.trim().toIntOrNull()
        if (port == null || port !in 1..65535) {
            _state.update { it.copy(pairingError = "请输入有效端口号（默认 48765）") }
            return
        }
        scope.launch {
            _state.update { it.copy(pairingBusy = true, pairingError = null) }
            val res = PairClient.pairManually(ip, port, code, certShortCode)
            handlePairResult(res, "manual_pair")
        }
    }

    private fun handlePairResult(res: Result<PairedHost>, tag: String) {
        res.onSuccess { host ->
            pairingStore.save(host)
            logDiag(tag, "ok pc=${host.pcName} addr=${host.activeIp}:${host.port}")
            _state.update {
                it.copy(
                    authState = PairedAuthState.Authorized(host),
                    storageWarning = null,
                    pairingBusy = false,
                    pairingError = null,
                    showPairingDialog = false
                )
            }
            lan.connect(host, tag)
        }.onFailure { err ->
            logDiag("${tag}_fail", err.message ?: "unknown")
            _state.update {
                it.copy(
                    pairingBusy = false,
                    pairingError = err.message ?: "配对失败，请确认手机与电脑在同一 Wi-Fi 且已开启接收器"
                )
            }
        }
    }

    fun reconnectNow() {
        val host = _state.value.pairedHost ?: return openPairingDialog()
        if (_state.value.authState is PairedAuthState.ExplicitlyRevoked) {
            openPairingDialog()
            return
        }
        _state.update { it.copy(authState = PairedAuthState.Authorized(host)) }
        lan.connect(host, "manual_reconnect")
    }

    fun searchSamePcOnLan() {
        val host = _state.value.pairedHost ?: return openPairingDialog()
        scope.launch {
            val found = lan.discoverAndReconnect(host)
            if (!found) {
                _state.update {
                    it.copy(
                        connectionState = ConnectionState.Disconnected(
                            com.saydralink.app.data.DisconnectCategory.SERVER_UNREACHABLE,
                            "局域网内未搜索到 ${host.pcName}（请确认电脑已开启接收器且在同一 Wi-Fi，或点「改地址」手动更新 IP）",
                            0
                        )
                    )
                }
            }
        }
    }

    fun updateAddressKeepAuth(newIp: String, newPortStr: String) {
        val existing = _state.value.pairedHost ?: return
        val port = newPortStr.trim().toIntOrNull()
        if (port == null || port !in 1..65535) {
            _state.update { it.copy(updateAddrError = "请输入有效端口号（默认 48765）") }
            return
        }
        scope.launch {
            _state.update { it.copy(updateAddrBusy = true, updateAddrError = null) }
            val verify = PairClient.verifyExistingHostAtNewAddress(existing, newIp, port)
            verify.onSuccess { (pcName, serverId) ->
                val updated = pairingStore.updateAddress(newIp.trim(), port, pcName, serverId) ?: existing.copy(
                    activeIp = newIp.trim(),
                    port = port,
                    ips = (listOf(newIp.trim()) + existing.ips).distinct()
                )
                logDiag("addr_updated", "new=${updated.activeIp}:${updated.port}")
                _state.update {
                    it.copy(
                        authState = PairedAuthState.Authorized(updated),
                        updateAddrBusy = false,
                        updateAddrError = null,
                        showUpdateAddrDialog = false
                    )
                }
                lan.connect(updated, "addr_updated")
            }.onFailure { err ->
                logDiag("addr_update_fail", err.message ?: "unknown")
                _state.update {
                    it.copy(
                        updateAddrBusy = false,
                        updateAddrError = err.message ?: "校验新地址失败，请确认 IP 正确且证书身份一致"
                    )
                }
            }
        }
    }

    fun unpairLocal() {
        logDiag("user_unpair", "")
        cancelMicRecording("unpair")
        stopSystemMic("unpair")
        stopSystemSpeech()
        lan.disconnect(clearHost = true)
        pairingStore.clear()
        _state.update {
            it.copy(
                authState = PairedAuthState.Unpaired,
                connectionState = ConnectionState.Idle,
                showPairingDialog = true,
                pairingError = null
            )
        }
    }

    // ---------- 三模式切换（共用一次配对、切走立即停止采集并清空电脑残余音频、保留草稿、绝不误发） ----------

    fun switchMode(target: AppMode) {
        if (_state.value.mode == target) return
        if (_state.value.micRecording || _state.value.micStarting) {
            cancelMicRecording("mode_switch")
        }
        if (_state.value.sysMicStreaming) {
            stopSystemMic("mode_switch")
        }
        if (_state.value.speechListening) {
            stopSystemSpeech()
        }
        lan.sendModeState(target)
        _state.update {
            it.copy(
                mode = target,
                micBanner = if (target == AppMode.MIC) null else it.micBanner,
                sysMicBanner = if (target == AppMode.SYSTEM_MIC) null else it.sysMicBanner,
                textBanner = if (target == AppMode.TEXT) null else it.textBanner
            )
        }
    }

    fun onMicPermissionDenied(permanent: Boolean) {
        _state.update {
            it.copy(
                micPermissionDeniedHint = if (permanent) {
                    "麦克风权限已被永久拒绝，请在系统应用设置中手动开启「麦克风」权限。"
                } else {
                    "未授予麦克风权限，无法开始录音或系统听写。请重新授权。"
                }
            )
        }
    }

    fun clearMicPermissionHint() {
        _state.update { it.copy(micPermissionDeniedHint = null) }
    }

    fun setMicRefineMode(mode: RefineMode) {
        _state.update { it.copy(micRefineMode = mode) }
    }

    fun setTextRefineMode(mode: RefineMode) {
        _state.update { it.copy(textRefineMode = mode) }
    }

    // ---------- 模式一：手机麦克风（Saydra 听写） ----------

    fun startMicRecording() {
        if (_state.value.mode != AppMode.MIC) return
        if (_state.value.micRecording || _state.value.micStarting) return
        if (!lan.isConnected()) {
            _state.update { it.copy(micBanner = "尚未连接到电脑，请点击上方「重新连接」或等待自动重连") }
            return
        }
        clearMicPermissionHint()
        val sid = UUID.randomUUID()
        activeAudioSessionId = sid
        activeAudioPurpose = "dictate"
        _state.update {
            it.copy(
                micStarting = true,
                micWaitingResult = false,
                partialSettled = "",
                partialTail = "",
                micBanner = "正在通知电脑启动 Saydra 听写…"
            )
        }

        if (!lan.sendAudioStart(sid, "dictate", _state.value.micRefineMode.wireValue)) {
            activeAudioSessionId = null
            activeAudioPurpose = null
            _state.update { it.copy(micStarting = false, micBanner = "发送开始指令失败，连接可能已断开") }
            return
        }

        val started = recorder.start(
            onFrame = { seq, pcmBytes, len, rms ->
                if (activeAudioSessionId == sid && lan.isConnected()) {
                    lan.sendAudioFrame(sid, seq, pcmBytes, len)
                    val visual = (rms * 6f).coerceIn(0f, 1f)
                    _state.update { it.copy(micLevel = visual) }
                }
            },
            onError = { msg ->
                scope.launch {
                    cancelMicRecording("mic_error")
                    _state.update { it.copy(micBanner = msg) }
                }
            }
        )
        if (!started) {
            lan.sendAudioCancel(sid, "mic_open_failed")
            activeAudioSessionId = null
            activeAudioPurpose = null
            _state.update { it.copy(micStarting = false, micLevel = 0f) }
            return
        }

        _state.update {
            it.copy(
                micStarting = false,
                micRecording = true,
                micBanner = "正在实时发送音频给电脑 Saydra 听写…"
            )
        }
    }

    fun stopMicRecording() {
        if (activeAudioPurpose != "dictate") return
        val sid = activeAudioSessionId ?: return
        activeAudioSessionId = null
        activeAudioPurpose = null
        val summary = recorder.stop()
        // 停止录音只结束当前录音状态，绝不影响已授权电脑和当前网络连接！
        _state.update {
            it.copy(
                micRecording = false,
                micStarting = false,
                micWaitingResult = true,
                micLevel = 0f,
                micBanner = "已释放手机麦克风，等待电脑输出最终文字…"
            )
        }
        if (!lan.sendAudioEnd(sid, summary.totalFrames, summary.totalSamples, _state.value.micRefineMode.wireValue)) {
            _state.update {
                it.copy(
                    micWaitingResult = false,
                    micBanner = "结束指令未能送达（连接已断开），电脑不会误贴"
                )
            }
        }
    }

    fun cancelMicRecording(reason: String = "user_cancel") {
        if (activeAudioPurpose != "dictate" && !_state.value.micRecording && !_state.value.micStarting) return
        val sid = if (activeAudioPurpose == "dictate") activeAudioSessionId else null
        if (activeAudioPurpose == "dictate") {
            activeAudioSessionId = null
            activeAudioPurpose = null
        }
        recorder.stop()
        if (sid != null) {
            lan.sendAudioCancel(sid, reason)
        }
        lan.clearPartialCaption()
        _state.update {
            it.copy(
                micRecording = false,
                micStarting = false,
                micWaitingResult = false,
                micLevel = 0f,
                partialSettled = "",
                partialTail = "",
                micBanner = if (reason == "user_cancel") "已取消录音并释放手机麦克风" else it.micBanner
            )
        }
    }

    // ---------- 模式二：电脑通用麦克风（供游戏 / Discord / 会议 / 录音软件使用，绝不触发 Saydra 识别或粘贴） ----------

    fun startSystemMic() {
        if (_state.value.mode != AppMode.SYSTEM_MIC) return
        if (_state.value.sysMicStreaming) return
        if (!lan.isConnected()) {
            _state.update { it.copy(sysMicBanner = "尚未连接到电脑，请先等待重连") }
            return
        }
        clearMicPermissionHint()
        val sid = UUID.randomUUID()
        activeAudioSessionId = sid
        activeAudioPurpose = "system_mic"

        if (!lan.sendAudioStart(sid, "system_mic")) {
            activeAudioSessionId = null
            activeAudioPurpose = null
            _state.update { it.copy(sysMicBanner = "发送启动指令失败，连接可能已断开") }
            return
        }

        val pcName = _state.value.pairedHost?.pcName ?: "Windows 电脑"
        SystemMicForegroundService.start(appContext, pcName)

        val silenceFrame = ByteArray(1280)
        val started = recorder.start(
            onFrame = { seq, pcmBytes, len, rms ->
                if (activeAudioSessionId == sid && lan.isConnected()) {
                    val muted = _state.value.sysMicMuted
                    if (muted) {
                        lan.sendAudioFrame(sid, seq, silenceFrame, len.coerceAtMost(silenceFrame.size))
                        _state.update { it.copy(sysMicLevel = 0f) }
                    } else {
                        lan.sendAudioFrame(sid, seq, pcmBytes, len)
                        _state.update { it.copy(sysMicLevel = (rms * 6f).coerceIn(0f, 1f)) }
                    }
                }
            },
            onError = { msg ->
                scope.launch {
                    stopSystemMic("mic_error")
                    _state.update { it.copy(sysMicBanner = msg) }
                }
            }
        )
        if (!started) {
            lan.sendAudioCancel(sid, "mic_open_failed")
            SystemMicForegroundService.stop(appContext)
            activeAudioSessionId = null
            activeAudioPurpose = null
            return
        }

        logDiag("sys_mic_start", "pc=$pcName")
        _state.update {
            it.copy(
                sysMicStreaming = true,
                sysMicBanner = "正在持续供音给其他 Windows 程序（不触发 Saydra 识别与粘贴；锁屏可从通知栏停止）"
            )
        }
    }

    fun stopSystemMic(reason: String = "user_stop") {
        if (activeAudioPurpose != "system_mic" && !_state.value.sysMicStreaming) return
        val sid = if (activeAudioPurpose == "system_mic") activeAudioSessionId else null
        if (activeAudioPurpose == "system_mic") {
            activeAudioSessionId = null
            activeAudioPurpose = null
        }
        val summary = recorder.stop()
        SystemMicForegroundService.stop(appContext)
        if (sid != null) {
            if (reason == "user_stop" || reason == "notification_stop") {
                lan.sendAudioEnd(sid, summary.totalFrames, summary.totalSamples)
            } else {
                lan.sendAudioCancel(sid, reason)
            }
        }
        logDiag("sys_mic_stop", "reason=$reason frames=${summary.totalFrames}")
        _state.update {
            it.copy(
                sysMicStreaming = false,
                sysMicLevel = 0f,
                sysMicBanner = "已停止电脑通用麦克风并释放手机麦克风（电脑端已清空残余音频恢复静音）"
            )
        }
    }

    fun toggleSystemMicMute() {
        _state.update { it.copy(sysMicMuted = !it.sysMicMuted) }
    }

    private fun stopAnyAudioCaptureLocally(reason: String) {
        activeAudioSessionId = null
        activeAudioPurpose = null
        recorder.stop()
        SystemMicForegroundService.stop(appContext)
        _state.update {
            it.copy(
                micRecording = false,
                micStarting = false,
                micWaitingResult = false,
                micLevel = 0f,
                sysMicStreaming = false,
                sysMicLevel = 0f
            )
        }
        logDiag("capture_stopped", "reason=$reason")
    }

    // ---------- 模式三：传文字（纯文本，绝不发音频） ----------

    fun updateDraftText(newText: String) {
        val saved = draftStore.updateText(newText)
        _state.update { it.copy(draftText = saved.text, draftMsgId = saved.msgId) }
    }

    fun appendSymbolToDraft(symbol: String) {
        updateDraftText(_state.value.draftText + symbol)
    }

    fun clearDraft() {
        draftStore.clear()
        val fresh = draftStore.load()
        _state.update {
            it.copy(draftText = fresh.text, draftMsgId = fresh.msgId, textBanner = "草稿已清空")
        }
    }

    fun startSystemSpeech() {
        if (_state.value.mode != AppMode.TEXT) return
        clearMicPermissionHint()
        _state.update { it.copy(speechListening = true, speechPartial = "", textBanner = "正在启动手机系统听写…") }
        speech.start(
            onReady = { _state.update { it.copy(textBanner = "请说话（手机本地听写，不会向电脑发送音频）") } },
            onPartial = { partial -> _state.update { it.copy(speechPartial = partial) } },
            onFinal = { finalText ->
                if (finalText.isNotEmpty()) {
                    val cur = _state.value.draftText
                    val merged = if (cur.isEmpty()) finalText else if (cur.endsWith("\n")) "$cur$finalText" else "$cur\n$finalText"
                    updateDraftText(merged)
                }
                _state.update {
                    it.copy(
                        speechListening = false,
                        speechPartial = "",
                        textBanner = if (finalText.isNotEmpty()) "听写完成，可编辑修改后再点「发到电脑」" else "未识别到语音内容"
                    )
                }
            },
            onError = { err ->
                _state.update { it.copy(speechListening = false, speechPartial = "", textBanner = err) }
            }
        )
    }

    fun stopSystemSpeech() {
        speech.stopListening()
        speech.destroy()
        _state.update { it.copy(speechListening = false, speechPartial = "") }
    }

    fun sendDraftToPc() {
        if (_state.value.mode != AppMode.TEXT) return
        if (_state.value.textSending) return
        val text = _state.value.draftText
        if (text.isEmpty()) {
            _state.update { it.copy(textBanner = "草稿为空，请先听写或输入文字") }
            return
        }
        if (!lan.isConnected()) {
            _state.update { it.copy(textBanner = "当前未连接到电脑，草稿已保留，重连后再试（不会重复粘贴）") }
            return
        }
        val msgId = _state.value.draftMsgId.ifBlank { draftStore.updateText(text).msgId }
        pendingTextMsgId = msgId
        _state.update { it.copy(textSending = true, textBanner = "正在发送纯文本到电脑…") }
        val sent = lan.sendText(msgId, text, _state.value.textRefineMode.wireValue)
        if (!sent) {
            pendingTextMsgId = null
            _state.update {
                it.copy(textSending = false, textBanner = "发送失败，草稿已保留；重连后点击「发到电脑」安全重试")
            }
            return
        }

        scope.launch {
            withTimeoutOrNull(8_000L) {
                while (pendingTextMsgId == msgId) {
                    delay(150)
                }
            }
            if (pendingTextMsgId == msgId) {
                pendingTextMsgId = null
                _state.update {
                    it.copy(
                        textSending = false,
                        textBanner = "等待电脑回执超时，草稿已保留；可点「发到电脑」安全重试（幂等防重）"
                    )
                }
            }
        }
    }

    fun release() {
        networkMonitor.stop()
        SystemMicForegroundService.onStopFromNotification = null
        cancelMicRecording("app_destroy")
        stopSystemMic("app_destroy")
        speech.destroy()
        lan.disconnect(clearHost = false)
        scope.cancel()
    }

    private fun formatTimings(res: AudioSessionResult): String {
        val parts = buildList {
            res.firstCaptionMs?.let { add("首字幕 ${it}ms") }
            res.stopToFinalMs?.let { add("停止到出字 ${it}ms") }
        }
        return if (parts.isEmpty()) "" else "（${parts.joinToString("，")}）"
    }
}
