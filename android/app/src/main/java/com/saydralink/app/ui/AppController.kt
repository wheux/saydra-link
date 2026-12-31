package com.saydralink.app.ui

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import com.saydralink.app.BuildConfig
import com.saydralink.app.audio.MicStreamRecorder
import com.saydralink.app.data.AppMode
import com.saydralink.app.data.DisconnectCategory
import com.saydralink.app.data.AppUpdateState
import com.saydralink.app.data.AudioSessionResult
import com.saydralink.app.data.ClipboardCacheStats
import com.saydralink.app.data.ClipboardCategory
import com.saydralink.app.data.ClipboardDbHelper
import com.saydralink.app.data.ClipboardEntry
import com.saydralink.app.data.ClipboardPrivacy
import com.saydralink.app.data.ConnectionState
import com.saydralink.app.data.DiagLogStore
import com.saydralink.app.data.DraftStore
import com.saydralink.app.data.MigrationBackup
import com.saydralink.app.data.PairedAuthState
import com.saydralink.app.data.PairedHost
import com.saydralink.app.data.PairingStore
import com.saydralink.app.data.PcHelloState
import com.saydralink.app.data.RefineMode
import com.saydralink.app.data.TransferDirection
import com.saydralink.app.data.TransferKind
import com.saydralink.app.data.TransferRecord
import com.saydralink.app.data.TransferStatus
import com.saydralink.app.data.TransferStore
import com.saydralink.app.network.AppUpdater
import com.saydralink.app.network.AudioFrameCodec
import com.saydralink.app.network.LanSessionClient
import com.saydralink.app.network.NetworkMonitor
import com.saydralink.app.network.PairClient
import com.saydralink.app.network.TransferHttpClient
import com.saydralink.app.service.ClipboardQuickNotification
import com.saydralink.app.service.FloatingClipboardOverlay
import com.saydralink.app.service.SystemMicForegroundService
import com.saydralink.app.speech.FormulaOutputFormat
import com.saydralink.app.speech.SubjectDictRule
import com.saydralink.app.speech.SubjectMode
import com.saydralink.app.speech.SubjectSpeechEngine
import com.saydralink.app.speech.SystemSpeechInput
import org.json.JSONArray
import org.json.JSONObject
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
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.io.File
import java.io.FileOutputStream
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
    val resumeOnReconnect: Boolean = false,
    val awaitingResume: Boolean = false,
    val sysMicStreaming: Boolean = false,
    val sysMicMuted: Boolean = false,
    val sysMicLevel: Float = 0f,
    val sysMicBanner: String? = null,
    val sysMicHd48k: Boolean = true,
    val sysMicAdpcm: Boolean = true,
    val sysMicAec: Boolean = true,
    val sysMicNs: Boolean = true,
    val sysMicAgc: Boolean = true,
    // v0.6.0 拍题 / 选图识公式直传电脑
    val ocrBusy: Boolean = false,
    val lastOcrText: String = "",
    val ocrBanner: String? = null,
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
    // 剪贴板与文件互传
    val transfers: List<TransferRecord> = emptyList(),
    val activeTransferCount: Int = 0,
    val transferBanner: String? = null,
    // v0.5.0 万能剪贴板（基于本地 SQLite + 独立图片缓存）
    val clipboardEntries: List<ClipboardEntry> = emptyList(),
    val clipboardCategory: ClipboardCategory = ClipboardCategory.ALL,
    val clipboardSearch: String = "",
    val clipboardStats: ClipboardCacheStats = ClipboardCacheStats(0, 0, 0, 0L),
    val clipboardPausedUntil: Long = 0L, // 0 未暂停，-1 永久暂停，>0 暂停至该时间戳
    val clipboardSensitiveFilter: Boolean = true,
    val clipboardSyncPcToPhone: Boolean = true,
    val clipboardSyncPhoneToPc: Boolean = true,
    val clipboardMaxItems: Int = 500,
    val clipboardRetentionDays: Int = 30,
    val clipboardNotifEnabled: Boolean = false,
    val clipboardOverlayEnabled: Boolean = false,
    val clipboardBanner: String? = null,
    val latestPcClipText: String? = null,
    // v0.5.0 学科语音输入模式
    val subjectMode: SubjectMode = SubjectMode.AUTO,
    val formulaFormat: FormulaOutputFormat = FormulaOutputFormat.UNICODE,
    val subjectDictRules: List<SubjectDictRule> = emptyList(),
    val lastDraftRaw: String = "",
    val lastDraftConverted: String = "",
    val lastDetectedSubject: SubjectMode = SubjectMode.DAILY,
    // 应用内更新与数据迁移
    val updateState: AppUpdateState = AppUpdateState.Idle,
    val showUpdateDialog: Boolean = false,
    val migrationBanner: String? = null,
    // 权限提示
    val micPermissionDeniedHint: String? = null
) {
    fun canResumeMic(id: String, age: Long, foreground: Boolean) =
        foreground && resumeOnReconnect && age in 0L..30_000L &&
            authState is PairedAuthState.Authorized && authState.host.deviceId == id &&
            !micRecording && !micStarting && !sysMicStreaming && !speechListening

    // 现有电脑端收到 mic / text 模式会终止通用麦，供音期间保持音频模式。
    val pcMode: AppMode
        get() = if (sysMicStreaming) AppMode.SYSTEM_MIC else mode

    fun selectPage(target: AppMode) = copy(
        mode = target,
        micBanner = if (target == AppMode.MIC) null else micBanner,
        sysMicBanner = if (target == AppMode.SYSTEM_MIC && !sysMicStreaming) null else sysMicBanner,
        textBanner = if (target == AppMode.TEXT) null else textBanner
    )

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
    val transferStore = TransferStore(appContext)
    val clipboardDb = ClipboardDbHelper(appContext)
    private val prefs = appContext.getSharedPreferences("saydra_v050_prefs", Context.MODE_PRIVATE)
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
    @Volatile private var activeTriggerId: String? = null
    @Volatile private var isAppForegrounded: Boolean = true
    @Volatile private var pendingTextMsgId: String? = null
    private val activeTransferIds = mutableSetOf<String>()
    private var deferredInstallRequested = false

    var onRemoteStartRequested: ((triggerId: String) -> Unit)? = null
    var onRequestInstallApk: ((File) -> Unit)? = null

    init {
        SubjectSpeechEngine.ensureLoaded(appContext)
        val loaded = pairingStore.loadDetailed()
        val savedHost = loaded.host
        val savedDraft = draftStore.load()
        val savedTransfers = transferStore.loadAll()
        val speechAvail = speech.checkAvailability()
        val savedSubject = SubjectMode.fromWire(prefs.getString("subject_mode", "auto"))
        val savedFormat = FormulaOutputFormat.fromWire(prefs.getString("formula_format", "unicode"))
        val savedDictRules = loadDictRulesFromPrefs()
        val clipMax = prefs.getInt("clip_max_items", 500)
        val clipDays = prefs.getInt("clip_retention_days", 30)
        val clipSens = prefs.getBoolean("clip_sensitive_filter", true)
        val clipPcToPhone = prefs.getBoolean("clip_sync_pc_to_phone", true)
        val clipPhoneToPc = prefs.getBoolean("clip_sync_phone_to_pc", true)
        val clipPaused = prefs.getLong("clip_paused_until", 0L)
        val clipNotif = prefs.getBoolean("clip_notif_enabled", false)
        val initialLogs = diagStore.append(
            "app_start",
            if (savedHost != null) "paired=${savedHost.pcName}(${savedHost.activeIp}:${savedHost.port})" else "unpaired"
        )

        val initialAuth = if (savedHost != null) PairedAuthState.Authorized(savedHost) else PairedAuthState.Unpaired
        val initialClips = clipboardDb.query(ClipboardCategory.ALL, "", 200)
        val initialStats = clipboardDb.getStats()
        val latestPc = clipboardDb.latestFromPc()?.text
        _state.update {
            it.copy(
                authState = initialAuth,
                storageWarning = loaded.storageError,
                diagLines = initialLogs,
                draftText = savedDraft.text,
                draftMsgId = savedDraft.msgId,
                transfers = savedTransfers,
                clipboardEntries = initialClips,
                clipboardStats = initialStats,
                clipboardPausedUntil = clipPaused,
                clipboardSensitiveFilter = clipSens,
                clipboardSyncPcToPhone = clipPcToPhone,
                clipboardSyncPhoneToPc = clipPhoneToPc,
                clipboardMaxItems = clipMax,
                clipboardRetentionDays = clipDays,
                clipboardNotifEnabled = clipNotif,
                latestPcClipText = latestPc,
                subjectMode = savedSubject,
                formulaFormat = savedFormat,
                subjectDictRules = savedDictRules,
                resumeOnReconnect = prefs.getBoolean("resume_mic", false),
                sysMicHd48k = prefs.getBoolean("sys_mic_hd48k", true),
                sysMicAdpcm = prefs.getBoolean("sys_mic_adpcm", true),
                sysMicAec = prefs.getBoolean("sys_mic_aec", true),
                sysMicNs = prefs.getBoolean("sys_mic_ns", true),
                sysMicAgc = prefs.getBoolean("sys_mic_agc", true),
                speechAvailable = speechAvail.available,
                speechAvailabilityHint = if (speechAvail.available) "" else speechAvail.detail,
                // 仅当真正未配对且无存储读取异常时才默认打开配对弹窗
                showPairingDialog = savedHost == null && loaded.storageError == null
            )
        }
        if (clipNotif) ClipboardQuickNotification.show(appContext, latestPc)

        SystemMicForegroundService.onStopFromNotification = {
            scope.launch { stopSystemMic("notification_stop") }
        }

        observeLanEvents()
        networkMonitor.start()
        if (savedHost != null) {
            lan.connect(savedHost, "app_start")
        }
        // 启动后静默检查一次独立发布源更新（不打扰正在使用的用户）
        scope.launch {
            delay(3500)
            checkForAppUpdate(silent = true)
        }
    }

    private fun logDiag(event: String, detail: String = "") {
        val updated = diagStore.append(event, detail)
        _state.update { it.copy(diagLines = updated) }
    }

    private var resumeTicket: Pair<String, Long>? = null
        set(value) {
            field = value
            _state.update { it.copy(awaitingResume = value != null) }
        }

    fun setResumeOption(enabled: Boolean) {
        if (!enabled) resumeTicket = null
        prefs.edit().putBoolean("resume_mic", enabled).apply()
        _state.update { it.copy(resumeOnReconnect = enabled) }
    }

    private fun observeLanEvents() {
        scope.launch {
            lan.connectionState.collect { conn ->
                _state.update { it.copy(connectionState = conn) }
                if (conn is ConnectionState.Connected) {
                    // 重连成功后自动续传等待中的分享/发送队列
                    autoSendPendingOutgoingTransfers()
                    val ticket = resumeTicket
                    resumeTicket = null
                    val ui = _state.value
                    if (ticket != null && ui.canResumeMic(ticket.first, android.os.SystemClock.elapsedRealtime() - ticket.second, isAppForegrounded) &&
                        appContext.checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) == android.content.pm.PackageManager.PERMISSION_GRANTED) {
                        startSystemMic(resuming = true)
                    }
                }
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
                    // 上一轮停止的回执可能晚于下一轮开麦，不能覆盖新会话。
                    if (activeAudioPurpose == "system_mic" && activeAudioSessionId?.toString() == res.sessionId) {
                        stopAnyAudioCaptureLocally("pc_stopped")
                        _state.update { it.copy(sysMicBanner = "电脑通用麦克风已停止，已释放本机麦克风") }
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
                    "manual_copy" -> if (res.reason == "draft_collected") "已加入电脑 AI 对话草稿" else {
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
                                    textBanner = if (ack.reason == "draft_collected") "已加入电脑 AI 对话草稿" else "文字已发送到电脑当前输入框$suffix"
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
                if (cat == DisconnectCategory.REVOKED || cat == DisconnectCategory.CERT_MISMATCH ||
                    cat == DisconnectCategory.REPLACED_BY_PEER || cat == DisconnectCategory.AUTH_REJECTED_NON_REVOKED ||
                    cat == DisconnectCategory.CLOSED_BY_SERVER || cat == DisconnectCategory.CLIENT_DISCONNECT) resumeTicket = null
                if (recorder.isRecording || activeAudioSessionId != null) {
                    val wasSysMic = activeAudioPurpose == "system_mic"
                    val ui = _state.value
                    val id = ui.pairedHost?.deviceId
                    val transient = cat == DisconnectCategory.NETWORK_LOST || cat == DisconnectCategory.TIMEOUT ||
                        cat == DisconnectCategory.SERVER_UNREACHABLE
                    if (transient && wasSysMic && ui.sysMicStreaming && ui.resumeOnReconnect && isAppForegrounded && id != null) {
                        val ticket = id to android.os.SystemClock.elapsedRealtime()
                        resumeTicket = ticket
                        scope.launch {
                            delay(30_000)
                            if (resumeTicket === ticket) resumeTicket = null
                        }
                    }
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
            lan.remoteTriggers.collect { cmd ->
                val tid = cmd.triggerId
                when (cmd.action) {
                    "start" -> {
                        if (_state.value.sysMicStreaming) {
                            // 电脑端 v0.5.3+ 已在本地并行分流通用麦 PCM 音频流，无需抢占手机麦克风；仅兼容旧电脑端做明确提示
                            val detail = "手机通用麦正在推流中，请升级电脑端到 v0.5.3+ 即可与听写无缝并行（无需切换模式）"
                            lan.sendRemoteAck(tid, "start", false, "vmic_streaming", detail)
                            _state.update { it.copy(sysMicBanner = detail) }
                            return@collect
                        }
                        if (!isAppForegrounded) {
                            val detail = "手机 Saydra Link 当前在后台或锁屏状态，受 Android 系统后台录音限制无法远程启动听写，请点亮并切回前台（或开启「通用麦」后台持续供音后即可锁屏并行听写）"
                            lan.sendRemoteAck(tid, "start", false, "background_restricted", detail)
                            return@collect
                        }
                        if (_state.value.micRecording || _state.value.micStarting) {
                            lan.sendRemoteAck(tid, "start", true, "ok", "手机已在录音中")
                            return@collect
                        }
                        val cb = onRemoteStartRequested
                        if (cb != null) {
                            cb.invoke(tid)
                        } else {
                            lan.sendRemoteAck(tid, "start", false, "not_ready", "手机端尚未就绪")
                        }
                    }
                    "stop" -> {
                        if (tid.isNotBlank() && activeTriggerId != null && activeTriggerId != tid) {
                            return@collect
                        }
                        if (_state.value.micRecording || _state.value.micStarting) {
                            stopMicRecording()
                        }
                        lan.sendRemoteAck(tid, "stop", true, "ok", "手机已停止录音")
                    }
                    "cancel" -> {
                        if (tid.isNotBlank() && activeTriggerId != null && activeTriggerId != tid) {
                            return@collect
                        }
                        if (_state.value.micRecording || _state.value.micStarting) {
                            cancelMicRecording(cmd.reason.ifBlank { "pc_cancel" })
                        }
                        lan.sendRemoteAck(tid, "cancel", true, "ok", "手机已取消录音")
                    }
                }
            }
        }
        scope.launch {
            lan.incomingTransfers.collect { rec ->
                handleIncomingTransferFromPc(rec)
            }
        }
        scope.launch {
            lan.transferAcks.collect { (id, status, err) ->
                updateTransferRecord(id, persist = true) { cur ->
                    cur.copy(
                        status = if (status == "done") TransferStatus.DONE else TransferStatus.ERROR,
                        transferredBytes = if (status == "done") cur.size else cur.transferredBytes,
                        error = if (status == "done") null else (err ?: "电脑端接收失败")
                    )
                }
                if (status == "done") {
                    _state.update { it.copy(transferBanner = "文字已发到电脑，可在电脑端一键复制") }
                } else {
                    _state.update { it.copy(transferBanner = "文字发送失败：${err ?: "未知错误"}，可点击重试") }
                }
            }
        }
        scope.launch {
            lan.dictSyncIncoming.collect { rulesJson ->
                mergeIncomingDictRules(rulesJson)
            }
        }
    }

    // ---------- 生命周期与自动重连（只恢复连接，绝不自动开麦，绝不清空配对与草稿） ----------

    fun onAppForegrounded() {
        isAppForegrounded = true
        logDiag("app_foreground", "mode=${_state.value.mode.wireValue}")
        autoReconnectIfAuthorized("foreground_resume")
    }

    fun onAppBackgrounded() {
        isAppForegrounded = false
        resumeTicket = null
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

    /**
     * v0.6.0 一键切换至 USB 有线直连（127.0.0.1:<port>，配合电脑端一键开启的 ADB 反向隧道，免 Wi-Fi 零丢包且突破校园网 AP 隔离）。
     */
    fun connectUsbWired() {
        val existing = _state.value.pairedHost ?: return openPairingDialog()
        if (_state.value.authState is PairedAuthState.ExplicitlyRevoked) {
            openPairingDialog()
            return
        }
        val usbHost = pairingStore.updateAddress("127.0.0.1", existing.port, existing.pcName, existing.serverId)
            ?: existing.copy(
                activeIp = "127.0.0.1",
                ips = (listOf("127.0.0.1") + existing.ips).distinct()
            )
        logDiag("usb_direct_connect", "addr=127.0.0.1:${usbHost.port}")
        _state.update { it.copy(authState = PairedAuthState.Authorized(usbHost)) }
        lan.connect(usbHost, "usb_direct")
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

    // 切页时结束前台听写，通用麦由用户独立控制。

    fun switchMode(target: AppMode) {
        if (_state.value.mode == target) return
        if (_state.value.micRecording || _state.value.micStarting) {
            cancelMicRecording("mode_switch")
        }
        if (_state.value.speechListening) {
            stopSystemSpeech()
        }
        _state.update { it.selectPage(target) }
        lan.sendModeState(_state.value.pcMode)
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

    fun rejectRemoteStart(triggerId: String, reason: String, detail: String) {
        if (triggerId.isNotBlank()) {
            lan.sendRemoteAck(triggerId, "start", false, reason, detail)
        }
    }

    fun startMicRecording(triggerId: String? = null) {
        resumeTicket = null
        val isRemote = !triggerId.isNullOrBlank()
        // 手动点击按钮仅限「听写」页；电脑快捷键远程触发在「通用麦待机」或「传文字」等非推流页面也可直接响应，无需手工切模式
        if (!isRemote && _state.value.mode != AppMode.MIC) {
            return
        }
        if (_state.value.sysMicStreaming) {
            if (isRemote) {
                lan.sendRemoteAck(triggerId!!, "start", false, "vmic_streaming", "通用麦推流中请由电脑端直接并行分流听写")
            }
            return
        }
        if (_state.value.micRecording || _state.value.micStarting) {
            if (!triggerId.isNullOrBlank()) {
                lan.sendRemoteAck(triggerId, "start", true, "ok", "手机已在录音中")
            }
            return
        }
        if (!lan.isConnected()) {
            _state.update { it.copy(micBanner = "尚未连接到电脑，请点击上方「重新连接」或等待自动重连") }
            return
        }
        clearMicPermissionHint()
        val sid = UUID.randomUUID()
        activeAudioSessionId = sid
        activeAudioPurpose = "dictate"
        activeTriggerId = triggerId?.takeIf { it.isNotBlank() }
        _state.update {
            it.copy(
                micStarting = true,
                micWaitingResult = false,
                partialSettled = "",
                partialTail = "",
                micBanner = "正在通知电脑启动 Saydra 听写…"
            )
        }

        if (!lan.sendAudioStart(sid, "dictate", _state.value.micRefineMode.wireValue, triggerId)) {
            activeAudioSessionId = null
            activeAudioPurpose = null
            activeTriggerId = null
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
            if (!triggerId.isNullOrBlank()) {
                lan.sendRemoteAck(triggerId, "start", false, "mic_open_failed", "手机麦克风初始化失败或被其他应用占用")
            }
            activeAudioSessionId = null
            activeAudioPurpose = null
            activeTriggerId = null
            _state.update { it.copy(micStarting = false, micLevel = 0f) }
            return
        }

        if (!triggerId.isNullOrBlank()) {
            lan.sendRemoteAck(triggerId, "start", true, "ok", "手机已开始采集语音")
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
        activeTriggerId = null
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
            activeTriggerId = null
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
        checkDeferredUpdateInstall()
    }

    // ---------- 模式二：电脑通用麦克风（供游戏 / Discord / 会议 / 录音软件使用，绝不触发 Saydra 识别或粘贴） ----------

    fun setSysMicOptions(
        hd48k: Boolean = _state.value.sysMicHd48k,
        adpcm: Boolean = _state.value.sysMicAdpcm,
        aec: Boolean = _state.value.sysMicAec,
        ns: Boolean = _state.value.sysMicNs,
        agc: Boolean = _state.value.sysMicAgc
    ) {
        prefs.edit()
            .putBoolean("sys_mic_hd48k", hd48k)
            .putBoolean("sys_mic_adpcm", adpcm)
            .putBoolean("sys_mic_aec", aec)
            .putBoolean("sys_mic_ns", ns)
            .putBoolean("sys_mic_agc", agc)
            .apply()
        _state.update {
            it.copy(
                sysMicHd48k = hd48k,
                sysMicAdpcm = adpcm,
                sysMicAec = aec,
                sysMicNs = ns,
                sysMicAgc = agc
            )
        }
    }

    fun recognizeStemPhotoToPc(uri: Uri) {
        val host = _state.value.pairedHost
        if (host == null) {
            openPairingDialog()
            return
        }
        val subject = _state.value.subjectMode.wireValue
        val format = if (_state.value.formulaFormat == FormulaOutputFormat.UNICODE) "unicode" else "markdown"
        scope.launch {
            _state.update {
                it.copy(
                    ocrBusy = true,
                    ocrBanner = "正在上传题目图片并提取数理化公式…"
                )
            }
            val res = TransferHttpClient.recognizeStemOcrFromUri(
                context = appContext,
                host = host,
                imageUri = uri,
                subject = subject,
                format = format,
                delivery = "paste"
            )
            res.onSuccess { r ->
                val actionDesc = if (r.deliveryStatus == "pasted") "已直接粘贴到电脑光标处" else "已复制到电脑剪贴板"
                _state.update {
                    it.copy(
                        ocrBusy = false,
                        lastOcrText = r.text,
                        ocrBanner = "拍题识公式完成（$actionDesc · ${(r.elapsedMs / 100) / 10.0}s）"
                    )
                }
            }.onFailure { err ->
                _state.update {
                    it.copy(
                        ocrBusy = false,
                        ocrBanner = "拍题识别失败：${err.message ?: "请检查电脑连接与视觉模型密钥"}"
                    )
                }
            }
        }
    }

    fun startSystemMic(resuming: Boolean = false) {
        resumeTicket = null
        if (!resuming && _state.value.mode != AppMode.SYSTEM_MIC) return
        if (_state.value.micRecording || _state.value.micStarting || _state.value.speechListening) return
        if (_state.value.sysMicStreaming) return
        if (!lan.isConnected()) {
            _state.update { it.copy(sysMicBanner = "尚未连接到电脑，请先等待重连") }
            return
        }
        clearMicPermissionHint()
        val cur = _state.value
        val sampleRate = if (cur.sysMicHd48k) AudioFrameCodec.SAMPLE_RATE_HD else AudioFrameCodec.SAMPLE_RATE
        val frameMs = if (cur.sysMicHd48k) AudioFrameCodec.FRAME_MS_LOW_LATENCY else AudioFrameCodec.FRAME_MS
        val useAdpcm = cur.sysMicAdpcm
        val sid = UUID.randomUUID()
        activeAudioSessionId = sid
        activeAudioPurpose = "system_mic"

        if (!lan.sendAudioStart(
                sessionId = sid,
                purpose = "system_mic",
                sampleRate = sampleRate,
                frameMs = frameMs,
                useAdpcm = useAdpcm,
                enableAec = cur.sysMicAec,
                enableNs = cur.sysMicNs,
                enableAgc = cur.sysMicAgc
            )
        ) {
            activeAudioSessionId = null
            activeAudioPurpose = null
            _state.update { it.copy(sysMicBanner = "发送启动指令失败，连接可能已断开") }
            return
        }

        if (resuming) lan.sendModeState(AppMode.SYSTEM_MIC)
        val pcName = _state.value.pairedHost?.pcName ?: "Windows 电脑"
        SystemMicForegroundService.start(appContext, pcName)

        val frameBytes = AudioFrameCodec.frameBytesFor(sampleRate, frameMs)
        val silenceFrame = ByteArray(frameBytes)
        val started = recorder.start(
            options = MicStreamRecorder.CaptureOptions(
                sampleRate = sampleRate,
                frameMs = frameMs,
                enableAec = cur.sysMicAec,
                enableNs = cur.sysMicNs,
                enableAgc = cur.sysMicAgc
            ),
            onFrame = { seq, pcmBytes, len, rms ->
                if (activeAudioSessionId == sid && lan.isConnected()) {
                    val muted = _state.value.sysMicMuted
                    if (muted) {
                        lan.sendAudioFrame(sid, seq, silenceFrame, len.coerceAtMost(silenceFrame.size), useAdpcm = useAdpcm)
                        _state.update { it.copy(sysMicLevel = 0f) }
                    } else {
                        lan.sendAudioFrame(sid, seq, pcmBytes, len, useAdpcm = useAdpcm)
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
            lan.sendModeState(_state.value.mode)
            SystemMicForegroundService.stop(appContext)
            activeAudioSessionId = null
            activeAudioPurpose = null
            return
        }

        logDiag("sys_mic_start", "pc=$pcName rate=$sampleRate adpcm=$useAdpcm aec=${cur.sysMicAec} ns=${cur.sysMicNs}")
        _state.update {
            it.copy(
                sysMicStreaming = true,
                sysMicBanner = "正在以 ${sampleRate / 1000}kHz${if (useAdpcm) " ADPCM 低带宽抗抖动" else ""} 持续供音（可直接按电脑快捷键 0ms 并行听写；锁屏可从通知栏停止）"
            )
        }
    }

    fun stopSystemMic(reason: String = "user_stop") {
        resumeTicket = null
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
        lan.sendModeState(_state.value.pcMode)
        checkDeferredUpdateInstall()
    }

    fun toggleSystemMicMute() {
        _state.update { it.copy(sysMicMuted = !it.sysMicMuted) }
    }

    private fun stopAnyAudioCaptureLocally(reason: String) {
        activeAudioSessionId = null
        activeAudioPurpose = null
        activeTriggerId = null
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
        lan.sendModeState(_state.value.pcMode)
        logDiag("capture_stopped", "reason=$reason")
        checkDeferredUpdateInstall()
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
        resumeTicket = null
        if (_state.value.mode != AppMode.TEXT || _state.value.sysMicStreaming) return
        clearMicPermissionHint()
        _state.update { it.copy(speechListening = true, speechPartial = "", textBanner = "正在启动手机系统听写…") }
        speech.start(
            onReady = { _state.update { it.copy(textBanner = "请说话（手机本地听写，不会向电脑发送音频）") } },
            onPartial = { partial -> _state.update { it.copy(speechPartial = partial) } },
            onFinal = { finalText ->
                if (finalText.isNotEmpty()) {
                    val transformed = SubjectSpeechEngine.transform(
                        rawText = finalText,
                        subject = _state.value.subjectMode,
                        format = _state.value.formulaFormat,
                        customRules = _state.value.subjectDictRules
                    )
                    val piece = transformed.convertedText
                    val cur = _state.value.draftText
                    val merged = if (cur.isEmpty()) piece else if (cur.endsWith("\n")) "$cur$piece" else "$cur\n$piece"
                    updateDraftText(merged)
                    _state.update {
                        it.copy(
                            lastDraftRaw = finalText,
                            lastDraftConverted = piece,
                            lastDetectedSubject = transformed.detectedSubject
                        )
                    }
                }
                _state.update {
                    it.copy(
                        speechListening = false,
                        speechPartial = "",
                        textBanner = if (finalText.isNotEmpty()) "听写并按「${_state.value.subjectMode.shortLabel}/${_state.value.formulaFormat.shortLabel}」转换完成，可编辑或还原原文后发送" else "未识别到语音内容"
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

    // ---------- 剪贴板与文件双向互传（复用已配对 TLS 1.3 连接，绝不发给未配对设备） ----------

    private fun upsertTransferRecord(rec: TransferRecord) {
        val nextList = _state.value.transfers.toMutableList()
        val idx = nextList.indexOfFirst { it.id == rec.id }
        if (idx >= 0) nextList[idx] = rec else nextList.add(0, rec)
        val trimmed = nextList.take(100)
        transferStore.saveAll(trimmed)
        _state.update { it.copy(transfers = trimmed, activeTransferCount = activeTransferIds.size) }
    }

    private fun updateTransferRecord(
        id: String,
        persist: Boolean = false,
        transform: (TransferRecord) -> TransferRecord
    ) {
        val list = _state.value.transfers.toMutableList()
        val idx = list.indexOfFirst { it.id == id }
        if (idx < 0) return
        list[idx] = transform(list[idx])
        // 风险 7 修复：进度刷新仅更新内存 StateFlow，绝不在每次进度回调全量序列化落盘
        if (persist) transferStore.saveAll(list)
        _state.update { it.copy(transfers = list, activeTransferCount = activeTransferIds.size) }
    }

    private fun markTransferActive(id: String, active: Boolean) {
        if (active) activeTransferIds.add(id) else activeTransferIds.remove(id)
        _state.update { it.copy(activeTransferCount = activeTransferIds.size) }
        if (!active) checkDeferredUpdateInstall()
    }

    private fun isClipboardPaused(): Boolean {
        val until = _state.value.clipboardPausedUntil
        if (until == -1L) return true
        if (until > 0L && System.currentTimeMillis() < until) return true
        if (until > 0L && System.currentTimeMillis() >= until) {
            prefs.edit().putLong("clip_paused_until", 0L).apply()
            _state.update { it.copy(clipboardPausedUntil = 0L) }
        }
        return false
    }

    private fun handleIncomingTransferFromPc(rec: TransferRecord) {
        val exists = _state.value.transfers.find { it.id == rec.id }
        if (exists != null && exists.status == TransferStatus.DONE && (rec.kind == TransferKind.TEXT || !exists.localPath.isNullOrBlank())) {
            return
        }
        upsertTransferRecord(rec)
        if (rec.kind == TransferKind.TEXT) {
            val txt = rec.text.orEmpty()
            if (txt.isNotEmpty() && _state.value.clipboardSyncPcToPhone && !isClipboardPaused()) {
                val pcName = _state.value.pairedHost?.pcName ?: "Windows 电脑"
                clipboardDb.recordText(
                    text = txt,
                    sourceDevice = pcName,
                    origin = "pc_to_phone",
                    maxItems = _state.value.clipboardMaxItems,
                    retentionDays = _state.value.clipboardRetentionDays
                )
                refreshClipboardList()
                if (_state.value.clipboardNotifEnabled) {
                    ClipboardQuickNotification.show(appContext, txt)
                }
            }
            _state.update { it.copy(transferBanner = "收到电脑复制的文字，点「复制」即可去微信粘贴") }
            return
        }
        // 电脑发来的截图或文件：立即自动流式下载到手机（同名不覆盖，实时向电脑回传进度）
        startDownloadFromPc(rec)
    }

    private fun startDownloadFromPc(rec: TransferRecord) {
        val host = (_state.value.authState as? PairedAuthState.Authorized)?.host ?: run {
            updateTransferRecord(rec.id, persist = true) { it.copy(status = TransferStatus.ERROR, error = "当前未配对电脑") }
            return
        }
        val path = rec.downloadPath
        if (path.isNullOrBlank()) {
            updateTransferRecord(rec.id, persist = true) { it.copy(status = TransferStatus.ERROR, error = "缺少电脑端下载地址") }
            return
        }
        markTransferActive(rec.id, true)
        updateTransferRecord(rec.id, persist = true) { it.copy(status = TransferStatus.TRANSFERRING, error = null) }

        scope.launch {
            val desiredName = rec.fileName ?: if (rec.kind == TransferKind.IMAGE) "screenshot_${System.currentTimeMillis()}.png" else "file_${System.currentTimeMillis()}.bin"
            val result = TransferHttpClient.downloadToUniqueFile(
                host = host,
                transferId = rec.id,
                downloadPath = path,
                targetDir = transferStore.receiveDir,
                desiredFileName = desiredName,
                expectedSize = rec.size,
                onProgress = { transferred, total ->
                    scope.launch {
                        updateTransferRecord(rec.id, persist = false) { cur ->
                            cur.copy(
                                status = TransferStatus.TRANSFERRING,
                                transferredBytes = transferred,
                                size = maxOf(cur.size, total)
                            )
                        }
                        lan.sendTransferProgress(rec.id, TransferStatus.TRANSFERRING, transferred, maxOf(rec.size, total))
                    }
                }
            )
            markTransferActive(rec.id, false)
            if (result.isSuccess) {
                val dl = result.getOrThrow()
                updateTransferRecord(rec.id, persist = true) { cur ->
                    cur.copy(
                        status = TransferStatus.DONE,
                        fileName = dl.localFile.name,
                        size = dl.size,
                        transferredBytes = dl.size,
                        localPath = dl.localFile.absolutePath,
                        error = null
                    )
                }
                if (rec.kind == TransferKind.IMAGE && _state.value.clipboardSyncPcToPhone && !isClipboardPaused()) {
                    val pcName = _state.value.pairedHost?.pcName ?: "Windows 电脑"
                    clipboardDb.recordImageFile(
                        sourceFile = dl.localFile,
                        mimeType = rec.mimeType,
                        sourceDevice = pcName,
                        origin = "pc_to_phone",
                        maxItems = _state.value.clipboardMaxItems,
                        retentionDays = _state.value.clipboardRetentionDays
                    )
                    refreshClipboardList()
                }
                lan.sendTransferProgress(rec.id, TransferStatus.DONE, dl.size, dl.size)
                _state.update {
                    it.copy(
                        transferBanner = if (rec.kind == TransferKind.IMAGE) {
                            "已收到电脑图片 ${dl.localFile.name}，可预览、保存相册或分享到微信"
                        } else {
                            "已收到电脑文件 ${dl.localFile.name}"
                        }
                    )
                }
            } else {
                val err = result.exceptionOrNull()?.message ?: "下载失败"
                updateTransferRecord(rec.id, persist = true) { cur ->
                    cur.copy(status = TransferStatus.ERROR, error = err)
                }
                lan.sendTransferProgress(rec.id, TransferStatus.ERROR, rec.transferredBytes, rec.size, err)
                _state.update { it.copy(transferBanner = "接收 ${rec.fileName ?: "文件"} 失败：$err（可点重试）") }
            }
        }
    }

    /**
     * 手机 → 电脑：从手机剪贴板发送文字，或系统「分享 → Saydra Link」传入文字。
     */
    fun sendTransferTextToPc(
        text: String,
        source: String = "clipboard",
        existingId: String? = null,
        bypassPrivacyCheck: Boolean = false
    ) {
        val clean = text
        if (clean.isEmpty()) {
            _state.update { it.copy(transferBanner = "剪贴板为空，请先复制文字再发送", clipboardBanner = "剪贴板为空") }
            return
        }
        if (!bypassPrivacyCheck && source == "clipboard" && _state.value.clipboardSensitiveFilter) {
            val sensitive = ClipboardPrivacy.detectSensitiveReason(clean)
            if (sensitive != null) {
                _state.update {
                    it.copy(
                        transferBanner = "检测到疑似敏感内容（$sensitive），已拦截自动发送与历史记录",
                        clipboardBanner = "已跳过敏感内容（$sensitive）；如需发送请关闭敏感过滤后手动重试"
                    )
                }
                return
            }
        }
        if (source == "clipboard" && isClipboardPaused() && !bypassPrivacyCheck) {
            _state.update { it.copy(clipboardBanner = "当前处于暂停同步状态，请先恢复同步再发送") }
            return
        }
        if (!_state.value.clipboardSyncPhoneToPc && source == "clipboard" && !bypassPrivacyCheck) {
            _state.update { it.copy(clipboardBanner = "已关闭「手机 → 电脑」剪贴板同步开关") }
            return
        }
        val id = existingId ?: UUID.randomUUID().toString()
        val byteLen = clean.toByteArray(Charsets.UTF_8).size.toLong()
        val host = (_state.value.authState as? PairedAuthState.Authorized)?.host
        if (host == null) {
            _state.update { it.copy(transferBanner = "尚未配对电脑，请先扫码配对", clipboardBanner = "尚未配对电脑") }
            return
        }
        clipboardDb.recordText(
            text = clean,
            sourceDevice = "本机手机",
            origin = "phone_to_pc",
            maxItems = _state.value.clipboardMaxItems,
            retentionDays = _state.value.clipboardRetentionDays
        )
        refreshClipboardList()
        val rec = TransferRecord(
            id = id,
            direction = TransferDirection.PHONE_TO_PC,
            kind = TransferKind.TEXT,
            status = if (lan.isConnected()) TransferStatus.TRANSFERRING else TransferStatus.PENDING,
            createdAt = System.currentTimeMillis(),
            text = clean,
            size = byteLen,
            transferredBytes = 0L,
            source = source
        )
        upsertTransferRecord(rec)

        if (!lan.isConnected()) {
            lan.reconnectIfNeeded(host, "transfer_text")
            _state.update { it.copy(transferBanner = "电脑暂未连上，已加入待发队列并正在重连，连上后自动发送") }
            return
        }
        val sent = lan.sendTransferText(id, clean, source)
        if (!sent) {
            updateTransferRecord(id, persist = true) { it.copy(status = TransferStatus.ERROR, error = "发送失败，连接可能已断开") }
            _state.update { it.copy(transferBanner = "文字发送失败，可点击重试") }
        } else {
            _state.update { it.copy(clipboardBanner = "已发送到电脑") }
        }
    }

    /**
     * 手机 → 电脑：通过系统文件选择器或外部 App「分享 → Saydra Link」发送图片/PDF/ZIP/任意文件。
     */
    fun sendFilesToPc(uris: List<Uri>, source: String = "manual") {
        if (uris.isEmpty()) return
        val host = (_state.value.authState as? PairedAuthState.Authorized)?.host
        if (host == null) {
            _state.update { it.copy(mode = AppMode.TRANSFER, transferBanner = "请先配对电脑后再发送文件") }
            return
        }
        if (_state.value.mode != AppMode.TRANSFER) {
            switchMode(AppMode.TRANSFER)
        }

        scope.launch {
            for (uri in uris) {
                val prepared = prepareOutgoingUri(uri, source)
                if (prepared.isFailure) {
                    val msg = prepared.exceptionOrNull()?.message ?: "读取文件失败"
                    _state.update { it.copy(transferBanner = "无法读取所选文件：$msg") }
                    continue
                }
                val rec = prepared.getOrThrow()
                upsertTransferRecord(rec)
                if (lan.isConnected()) {
                    startUploadToPc(rec)
                } else {
                    lan.reconnectIfNeeded(host, "transfer_file")
                    _state.update { it.copy(transferBanner = "已加入待发队列（${rec.fileName}），正在重连电脑…") }
                }
            }
        }
    }

    /**
     * 将系统分享/文件选择器传入的 URI 读取元数据并暂存一份到私有 outgoing 缓存，确保切后台或断线重试绝不因临时 URI 权限过期失败。
     */
    private suspend fun prepareOutgoingUri(uri: Uri, source: String): Result<TransferRecord> = withContext(Dispatchers.IO) {
        runCatching {
            val resolver = appContext.contentResolver
            var displayName: String? = null
            var reportedSize = -1L
            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    val nameIdx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    val sizeIdx = c.getColumnIndex(OpenableColumns.SIZE)
                    if (nameIdx >= 0) displayName = c.getString(nameIdx)
                    if (sizeIdx >= 0 && !c.isNull(sizeIdx)) reportedSize = c.getLong(sizeIdx)
                }
            }
            val rawMime = resolver.getType(uri)
            val fallbackExt = when {
                rawMime == "application/pdf" -> ".pdf"
                rawMime == "application/zip" -> ".zip"
                rawMime == "image/png" -> ".png"
                rawMime == "image/jpeg" -> ".jpg"
                rawMime?.startsWith("image/") == true -> ".png"
                else -> ".bin"
            }
            val safeName = TransferStore.sanitizeFileName(displayName, "share_${System.currentTimeMillis()}$fallbackExt")
            val mime = TransferStore.guessMimeType(safeName, rawMime)
            val kind = if (TransferStore.isImage(mime, safeName)) TransferKind.IMAGE else TransferKind.FILE
            val id = UUID.randomUUID().toString()

            // 缓存到本地私有目录（<= 80MB 全量拷贝保底重试；超大文件保留 URI 流式读取）
            var cachedPath: String? = null
            var actualSize = reportedSize.coerceAtLeast(0L)
            if (reportedSize <= 80L * 1024L * 1024L) {
                val staged = File(transferStore.outgoingCacheDir, "${id}_$safeName")
                resolver.openInputStream(uri)?.use { input ->
                    FileOutputStream(staged).use { out ->
                        actualSize = input.copyTo(out)
                    }
                } ?: error("无法打开所选文件内容")
                cachedPath = staged.absolutePath
            }

            TransferRecord(
                id = id,
                direction = TransferDirection.PHONE_TO_PC,
                kind = kind,
                status = TransferStatus.PENDING,
                createdAt = System.currentTimeMillis(),
                fileName = safeName,
                mimeType = mime,
                size = actualSize,
                transferredBytes = 0L,
                localPath = cachedPath,
                sourceUri = uri.toString(),
                source = source
            )
        }
    }

    private fun startUploadToPc(rec: TransferRecord) {
        val host = (_state.value.authState as? PairedAuthState.Authorized)?.host ?: run {
            updateTransferRecord(rec.id, persist = true) { it.copy(status = TransferStatus.ERROR, error = "当前未配对电脑") }
            return
        }
        markTransferActive(rec.id, true)
        updateTransferRecord(rec.id, persist = true) { it.copy(status = TransferStatus.TRANSFERRING, error = null) }

        scope.launch {
            val localFile = rec.localPath?.let { File(it) }?.takeIf { it.exists() }
            val uri = rec.sourceUri?.let { runCatching { Uri.parse(it) }.getOrNull() }
            val result = TransferHttpClient.uploadFromUriOrFile(
                context = appContext,
                host = host,
                transferId = rec.id,
                fileName = rec.fileName ?: "file.bin",
                mimeType = rec.mimeType ?: "application/octet-stream",
                totalSize = rec.size,
                kind = rec.kind,
                source = rec.source,
                sourceUri = uri,
                localFile = localFile,
                onProgress = { transferred, total ->
                    scope.launch {
                        updateTransferRecord(rec.id, persist = false) { cur ->
                            cur.copy(
                                status = TransferStatus.TRANSFERRING,
                                transferredBytes = transferred,
                                size = maxOf(cur.size, total)
                            )
                        }
                    }
                }
            )
            markTransferActive(rec.id, false)
            if (result.isSuccess) {
                val up = result.getOrThrow()
                updateTransferRecord(rec.id, persist = true) { cur ->
                    cur.copy(
                        status = TransferStatus.DONE,
                        size = up.size,
                        transferredBytes = up.size,
                        error = null
                    )
                }
                _state.update { it.copy(transferBanner = "已发送 ${up.serverFileName} 到电脑") }
            } else {
                val err = result.exceptionOrNull()?.message ?: "上传失败"
                updateTransferRecord(rec.id, persist = true) { cur ->
                    cur.copy(status = TransferStatus.ERROR, error = err)
                }
                _state.update { it.copy(transferBanner = "发送 ${rec.fileName ?: "文件"} 失败：$err（可点重试）") }
            }
        }
    }

    private fun autoSendPendingOutgoingTransfers() {
        val pending = _state.value.transfers.filter {
            it.direction == TransferDirection.PHONE_TO_PC && it.status == TransferStatus.PENDING
        }.reversed()
        for (rec in pending) {
            if (rec.kind == TransferKind.TEXT && !rec.text.isNullOrEmpty()) {
                sendTransferTextToPc(rec.text, rec.source, existingId = rec.id)
            } else if (rec.kind != TransferKind.TEXT) {
                startUploadToPc(rec)
            }
        }
    }

    fun retryTransfer(id: String) {
        val rec = _state.value.transfers.find { it.id == id } ?: return
        if (rec.direction == TransferDirection.PC_TO_PHONE) {
            if (rec.kind != TransferKind.TEXT) startDownloadFromPc(rec)
        } else {
            if (rec.kind == TransferKind.TEXT && !rec.text.isNullOrEmpty()) {
                sendTransferTextToPc(rec.text, rec.source, existingId = rec.id)
            } else {
                startUploadToPc(rec)
            }
        }
    }

    fun saveTransferToPublic(rec: TransferRecord) {
        val path = rec.localPath ?: return
        scope.launch(Dispatchers.IO) {
            val res = transferStore.exportToPublicStorage(
                localFile = File(path),
                displayName = rec.fileName ?: File(path).name,
                mimeType = rec.mimeType ?: "application/octet-stream",
                asImage = rec.kind == TransferKind.IMAGE
            )
            withContext(Dispatchers.Main) {
                _state.update {
                    it.copy(
                        transferBanner = res.getOrElse { e -> "保存失败：${e.message}" }
                    )
                }
            }
        }
    }

    fun deleteTransfer(id: String) {
        val next = _state.value.transfers.filterNot { it.id == id }
        transferStore.saveAll(next)
        _state.update { it.copy(transfers = next) }
    }

    fun clearTransfers() {
        val kept = _state.value.transfers.filter { activeTransferIds.contains(it.id) }
        transferStore.saveAll(kept)
        _state.update { it.copy(transfers = kept, transferBanner = "互传历史已清空") }
    }

    fun setTransferBanner(msg: String) {
        _state.update { it.copy(transferBanner = msg) }
    }

    // ---------- v0.5.0 万能剪贴板管理（SQLite 历史、分类、搜索、收藏置顶、批量删、暂停、隐私与快捷入口） ----------

    fun refreshClipboardList() {
        val cat = _state.value.clipboardCategory
        val q = _state.value.clipboardSearch
        val list = clipboardDb.query(cat, q, 250)
        val stats = clipboardDb.getStats()
        val latest = clipboardDb.latestFromPc()?.text
        _state.update {
            it.copy(
                clipboardEntries = list,
                clipboardStats = stats,
                latestPcClipText = latest
            )
        }
    }

    fun setClipboardCategory(cat: ClipboardCategory) {
        _state.update { it.copy(clipboardCategory = cat) }
        refreshClipboardList()
    }

    fun setClipboardSearch(query: String) {
        _state.update { it.copy(clipboardSearch = query) }
        refreshClipboardList()
    }

    fun toggleClipboardFavorite(id: String) {
        clipboardDb.toggleFavorite(id)
        refreshClipboardList()
    }

    fun toggleClipboardPinned(id: String) {
        clipboardDb.togglePinned(id)
        refreshClipboardList()
    }

    fun deleteClipboardEntries(ids: Collection<String>) {
        val n = clipboardDb.deleteIds(ids)
        refreshClipboardList()
        _state.update { it.copy(clipboardBanner = "已删除 $n 条剪贴板历史") }
    }

    fun clearClipboardHistoryKeepFavorites() {
        val n = clipboardDb.clearHistory(keepFavorites = true)
        refreshClipboardList()
        _state.update { it.copy(clipboardBanner = "已清空 $n 条非收藏历史（收藏已保留）") }
    }

    fun cleanClipboardImageCache() {
        val (files, bytes) = clipboardDb.cleanCache(includeNonFavImages = true)
        refreshClipboardList()
        _state.update { it.copy(clipboardBanner = "已清理 $files 张非收藏缓存图片，释放 ${bytes / 1024} KB") }
    }

    fun pauseClipboardSync(durationMs: Long) {
        val until = if (durationMs < 0L) -1L else System.currentTimeMillis() + durationMs
        prefs.edit().putLong("clip_paused_until", until).apply()
        _state.update { it.copy(clipboardPausedUntil = until, clipboardBanner = "已暂停剪贴板同步") }
    }

    fun resumeClipboardSync() {
        prefs.edit().putLong("clip_paused_until", 0L).apply()
        _state.update { it.copy(clipboardPausedUntil = 0L, clipboardBanner = "已恢复剪贴板同步（断线/暂停期间内容不补发）") }
    }

    fun setClipboardSensitiveFilter(enabled: Boolean) {
        prefs.edit().putBoolean("clip_sensitive_filter", enabled).apply()
        _state.update { it.copy(clipboardSensitiveFilter = enabled) }
    }

    fun setClipboardSyncDirections(pcToPhone: Boolean, phoneToPc: Boolean) {
        prefs.edit()
            .putBoolean("clip_sync_pc_to_phone", pcToPhone)
            .putBoolean("clip_sync_phone_to_pc", phoneToPc)
            .apply()
        _state.update { it.copy(clipboardSyncPcToPhone = pcToPhone, clipboardSyncPhoneToPc = phoneToPc) }
    }

    fun updateClipboardRetention(maxItems: Int, retentionDays: Int) {
        val cap = maxItems.coerceIn(20, 5000)
        val days = retentionDays.coerceIn(0, 3650)
        prefs.edit().putInt("clip_max_items", cap).putInt("clip_retention_days", days).apply()
        clipboardDb.prune(cap, days)
        _state.update { it.copy(clipboardMaxItems = cap, clipboardRetentionDays = days) }
        refreshClipboardList()
    }

    fun setClipboardNotificationEnabled(enabled: Boolean) {
        prefs.edit().putBoolean("clip_notif_enabled", enabled).apply()
        _state.update { it.copy(clipboardNotifEnabled = enabled) }
        if (enabled) ClipboardQuickNotification.show(appContext, _state.value.latestPcClipText)
        else ClipboardQuickNotification.hide(appContext)
    }

    fun setClipboardOverlayEnabled(enabled: Boolean): Boolean {
        if (!enabled) {
            FloatingClipboardOverlay.hide(appContext)
            _state.update { it.copy(clipboardOverlayEnabled = false, clipboardBanner = "已关闭悬浮窗快捷入口") }
            return true
        }
        if (!FloatingClipboardOverlay.canDraw(appContext)) {
            _state.update { it.copy(clipboardBanner = "需要授予悬浮窗权限才能开启快捷悬浮球") }
            return false
        }
        val ok = FloatingClipboardOverlay.show(appContext)
        _state.update { it.copy(clipboardOverlayEnabled = ok) }
        return ok
    }

    fun resendClipboardEntryToPc(entry: ClipboardEntry) {
        if (entry.kind == "image" && !entry.imagePath.isNullOrBlank()) {
            val f = File(entry.imagePath)
            if (f.exists()) {
                val rec = TransferRecord(
                    id = UUID.randomUUID().toString(),
                    direction = TransferDirection.PHONE_TO_PC,
                    kind = TransferKind.IMAGE,
                    status = TransferStatus.PENDING,
                    createdAt = System.currentTimeMillis(),
                    fileName = f.name,
                    mimeType = entry.mimeType ?: "image/png",
                    size = f.length(),
                    localPath = f.absolutePath,
                    source = "clipboard"
                )
                upsertTransferRecord(rec)
                startUploadToPc(rec)
                _state.update { it.copy(clipboardBanner = "正在重发图片到电脑…") }
            }
            return
        }
        val txt = entry.text.orEmpty()
        if (txt.isNotEmpty()) {
            // 支持手动重新发送相同内容（绕过自动去重拦截）
            sendTransferTextToPc(txt, source = "clipboard", bypassPrivacyCheck = true)
        }
    }

    fun saveClipboardImageToGallery(entry: ClipboardEntry) {
        val p = entry.imagePath ?: return
        val f = File(p)
        if (!f.exists()) return
        scope.launch(Dispatchers.IO) {
            val res = transferStore.exportToPublicStorage(f, f.name, entry.mimeType ?: "image/png", asImage = true)
            withContext(Dispatchers.Main) {
                _state.update { it.copy(clipboardBanner = res.getOrElse { e -> "保存失败：${e.message}" }) }
            }
        }
    }

    // ---------- v0.5.0 学科语音输入模式与个人词典同步 ----------

    fun setSubjectMode(mode: SubjectMode) {
        prefs.edit().putString("subject_mode", mode.wireValue).apply()
        _state.update { it.copy(subjectMode = mode) }
    }

    fun setFormulaFormat(format: FormulaOutputFormat) {
        prefs.edit().putString("formula_format", format.wireValue).apply()
        _state.update { it.copy(formulaFormat = format) }
    }

    fun applySubjectTransformToDraft() {
        val raw = _state.value.draftText
        if (raw.isBlank()) return
        val out = SubjectSpeechEngine.transform(
            rawText = raw,
            subject = _state.value.subjectMode,
            format = _state.value.formulaFormat,
            customRules = _state.value.subjectDictRules
        )
        updateDraftText(out.convertedText)
        _state.update {
            it.copy(
                lastDraftRaw = raw,
                lastDraftConverted = out.convertedText,
                lastDetectedSubject = out.detectedSubject,
                textBanner = "已按「${out.detectedSubject.shortLabel} / ${_state.value.formulaFormat.shortLabel}」完成本地学科转换"
            )
        }
    }

    fun restoreDraftRaw() {
        val raw = _state.value.lastDraftRaw
        if (raw.isNotEmpty()) {
            updateDraftText(raw)
            _state.update { it.copy(textBanner = "已恢复转换前原文") }
        }
    }

    private fun loadDictRulesFromPrefs(): List<SubjectDictRule> {
        val raw = prefs.getString("subject_dict_rules", null) ?: return emptyList()
        return runCatching {
            val arr = JSONArray(raw)
            buildList {
                for (i in 0 until arr.length()) {
                    val o = arr.optJSONObject(i) ?: continue
                    val subArr = o.optJSONArray("subjects")
                    val subs = buildList {
                        if (subArr != null) {
                            for (j in 0 until subArr.length()) {
                                subArr.optString(j).takeIf { it.isNotBlank() && it != "all" }?.let { add(it) }
                            }
                        }
                    }
                    add(
                        SubjectDictRule(
                            id = o.optString("id", "r-$i"),
                            from = o.optString("from"),
                            to = o.optString("to"),
                            subjects = subs,
                            caseSensitive = o.optBoolean("caseSensitive", false),
                            enabled = o.optBoolean("enabled", true),
                            priority = o.optInt("priority", 10)
                        )
                    )
                }
            }
        }.getOrDefault(emptyList())
    }

    private fun mergeIncomingDictRules(rawJson: String) {
        val incoming = runCatching {
            val arr = JSONArray(rawJson)
            buildList {
                for (i in 0 until arr.length()) {
                    val o = arr.optJSONObject(i) ?: continue
                    val from = o.optString("from").trim()
                    val to = o.optString("to").trim()
                    if (from.isEmpty() || to.isEmpty()) continue
                    val subArr = o.optJSONArray("subjects")
                    val subs = buildList {
                        if (subArr != null) {
                            for (j in 0 until subArr.length()) {
                                subArr.optString(j).takeIf { it.isNotBlank() && it != "all" }?.let { add(it) }
                            }
                        }
                    }
                    add(
                        SubjectDictRule(
                            id = o.optString("id", "sync-$i"),
                            from = from,
                            to = to,
                            subjects = subs,
                            caseSensitive = o.optBoolean("caseSensitive", false),
                            enabled = o.optBoolean("enabled", true),
                            priority = o.optInt("priority", 10)
                        )
                    )
                }
            }
        }.getOrDefault(emptyList())
        if (incoming.isEmpty()) return
        val merged = linkedMapOf<String, SubjectDictRule>()
        for (r in _state.value.subjectDictRules) merged["${r.from.lowercase()}|${r.subjects.joinToString(",")}"] = r
        for (r in incoming) merged["${r.from.lowercase()}|${r.subjects.joinToString(",")}"] = r
        val finalList = merged.values.toList()
        val serialized = JSONArray().apply {
            for (r in finalList) {
                put(
                    JSONObject().apply {
                        put("id", r.id)
                        put("from", r.from)
                        put("to", r.to)
                        put("subjects", JSONArray(r.subjects))
                        put("caseSensitive", r.caseSensitive)
                        put("enabled", r.enabled)
                        put("priority", r.priority)
                    }
                )
            }
        }.toString()
        prefs.edit().putString("subject_dict_rules", serialized).apply()
        _state.update { it.copy(subjectDictRules = finalList, textBanner = "已从电脑同步 ${incoming.size} 条学科纠错规则") }
    }

    // ---------- 应用内更新（独立 HTTPS 发布源 + 录音/传文件延后安装）与加密迁移 ----------

    fun openUpdateDialog() {
        _state.update { it.copy(showUpdateDialog = true, migrationBanner = null) }
    }

    fun closeUpdateDialog() {
        _state.update { it.copy(showUpdateDialog = false) }
    }

    private fun currentBusyReasonForUpdate(): String? {
        val s = _state.value
        if (s.micRecording || s.micStarting || s.micWaitingResult) return "正在语音录音"
        if (s.sysMicStreaming) return "正在使用电脑通用麦克风"
        if (activeTransferIds.isNotEmpty()) return "正在传输文件"
        return null
    }

    fun checkForAppUpdate(silent: Boolean = false) {
        if (_state.value.updateState is AppUpdateState.Checking || _state.value.updateState is AppUpdateState.Downloading) return
        if (!silent) _state.update { it.copy(updateState = AppUpdateState.Checking) }
        scope.launch {
            val res = AppUpdater.checkLatestRelease()
            if (res.isSuccess) {
                val remote = res.getOrThrow()
                val newer = AppUpdater.isNewer(
                    currentVersionCode = BuildConfig.VERSION_CODE,
                    currentVersionName = BuildConfig.VERSION_NAME,
                    remoteVersionCode = remote.versionCode,
                    remoteVersionName = remote.versionName
                )
                if (newer) {
                    logDiag("update_available", "remote=${remote.versionName}(${remote.versionCode})")
                    _state.update { it.copy(updateState = AppUpdateState.Available(remote)) }
                } else if (!silent) {
                    _state.update { it.copy(updateState = AppUpdateState.Latest(BuildConfig.VERSION_NAME)) }
                }
            } else if (!silent) {
                val msg = res.exceptionOrNull()?.message ?: "检查更新失败"
                _state.update { it.copy(updateState = AppUpdateState.Error(msg)) }
            }
        }
    }

    fun downloadAppUpdate() {
        val cur = _state.value.updateState
        val release = when (cur) {
            is AppUpdateState.Available -> cur.release
            else -> return
        }
        _state.update { it.copy(updateState = AppUpdateState.Downloading(release, 0)) }
        scope.launch {
            val res = AppUpdater.downloadApk(appContext, release) { pct ->
                scope.launch {
                    val st = _state.value.updateState
                    if (st is AppUpdateState.Downloading && st.percent != pct) {
                        _state.update { it.copy(updateState = st.copy(percent = pct)) }
                    }
                }
            }
            if (res.isSuccess) {
                val apkFile = res.getOrThrow()
                val busy = currentBusyReasonForUpdate()
                if (busy != null) {
                    deferredInstallRequested = true
                    _state.update {
                        it.copy(
                            updateState = AppUpdateState.ReadyToInstall(
                                release = release,
                                apkFilePath = apkFile.absolutePath,
                                deferredReason = "${busy}，已延后安装，结束后将自动提示系统确认安装"
                            )
                        )
                    }
                } else {
                    deferredInstallRequested = false
                    _state.update {
                        it.copy(updateState = AppUpdateState.ReadyToInstall(release, apkFile.absolutePath))
                    }
                    onRequestInstallApk?.invoke(apkFile)
                }
            } else {
                val msg = res.exceptionOrNull()?.message ?: "下载安装包失败"
                _state.update { it.copy(updateState = AppUpdateState.Error(msg)) }
            }
        }
    }

    fun requestInstallDownloadedUpdate() {
        val cur = _state.value.updateState as? AppUpdateState.ReadyToInstall ?: return
        val busy = currentBusyReasonForUpdate()
        if (busy != null) {
            deferredInstallRequested = true
            _state.update {
                it.copy(updateState = cur.copy(deferredReason = "${busy}，已延后安装，结束后将自动继续"))
            }
            return
        }
        val apkFile = File(cur.apkFilePath)
        if (!apkFile.exists()) {
            _state.update { it.copy(updateState = AppUpdateState.Available(cur.release)) }
            return
        }
        deferredInstallRequested = false
        _state.update { it.copy(updateState = cur.copy(deferredReason = null)) }
        onRequestInstallApk?.invoke(apkFile)
    }

    private fun checkDeferredUpdateInstall() {
        val cur = _state.value.updateState as? AppUpdateState.ReadyToInstall ?: return
        if (currentBusyReasonForUpdate() != null) return
        if (deferredInstallRequested) {
            deferredInstallRequested = false
            val apkFile = File(cur.apkFilePath)
            _state.update { it.copy(updateState = cur.copy(deferredReason = null)) }
            if (apkFile.exists()) {
                onRequestInstallApk?.invoke(apkFile)
            }
        } else if (cur.deferredReason != null) {
            _state.update { it.copy(updateState = cur.copy(deferredReason = null)) }
        }
    }

    /**
     * 导出加密迁移包（供切换正式签名或换机时完整保留配对与草稿）。
     */
    fun exportMigrationBundle(passphrase: String): Result<String> {
        val s = _state.value
        val snapshot = MigrationBackup.Snapshot(
            host = s.pairedHost,
            draftText = s.draftText,
            draftMsgId = s.draftMsgId,
            micRefineMode = s.micRefineMode,
            textRefineMode = s.textRefineMode
        )
        return runCatching { MigrationBackup.exportEncrypted(snapshot, passphrase) }
    }

    /**
     * 导入加密迁移包并立即恢复配对电脑、未发草稿与润色偏好，随后自动重连电脑（无需重新扫码）。
     */
    fun importMigrationBundle(rawJson: String, passphrase: String): Result<String> {
        return runCatching {
            val snap = MigrationBackup.importEncrypted(rawJson, passphrase)
            if (snap.draftText.isNotEmpty()) {
                draftStore.updateText(snap.draftText)
            }
            val restoredHost = snap.host
            if (restoredHost != null) {
                pairingStore.save(restoredHost)
            }
            val freshDraft = draftStore.load()
            _state.update {
                it.copy(
                    authState = if (restoredHost != null) PairedAuthState.Authorized(restoredHost) else it.authState,
                    draftText = freshDraft.text,
                    draftMsgId = freshDraft.msgId,
                    micRefineMode = snap.micRefineMode,
                    textRefineMode = snap.textRefineMode,
                    showPairingDialog = false,
                    migrationBanner = if (restoredHost != null) {
                        "已恢复配对电脑「${restoredHost.pcName}」及草稿设置，正在自动重连（无需重新扫码）"
                    } else {
                        "已恢复草稿与偏好设置"
                    }
                )
            }
            if (restoredHost != null) {
                lan.connect(restoredHost, "migration_import")
            }
            "恢复成功"
        }.onFailure { err ->
            _state.update { it.copy(migrationBanner = "导入失败：${err.message}") }
        }
    }

    fun setMigrationBanner(msg: String) {
        _state.update { it.copy(migrationBanner = msg) }
    }

    fun release() {
        networkMonitor.stop()
        SystemMicForegroundService.onStopFromNotification = null
        FloatingClipboardOverlay.hide(appContext)
        cancelMicRecording("app_destroy")
        stopSystemMic("app_destroy")
        speech.destroy()
        lan.disconnect(clearHost = false)
        clipboardDb.close()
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
