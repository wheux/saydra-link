package com.saydralink.app.ui

import androidx.compose.foundation.Image
import androidx.compose.ui.res.painterResource
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Switch
import com.saydralink.app.R
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.ContentPaste
import androidx.compose.material.icons.filled.EditNote
import androidx.compose.material.icons.filled.HeadsetMic
import androidx.compose.material.icons.filled.Link
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.MicOff
import androidx.compose.material.icons.filled.QrCodeScanner
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.filled.SwapHoriz
import androidx.compose.material.icons.filled.SystemUpdate
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.AssistChip
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.saydralink.app.data.AppMode
import com.saydralink.app.data.AppUpdateState
import com.saydralink.app.data.ClipboardCategory
import com.saydralink.app.data.ClipboardEntry
import com.saydralink.app.data.ConnectionState
import com.saydralink.app.data.PairedAuthState
import com.saydralink.app.data.RefineMode
import com.saydralink.app.data.TransferRecord
import com.saydralink.app.speech.FormulaOutputFormat
import com.saydralink.app.speech.SubjectMode

@Composable
fun MainScreen(
    state: AppUiState,
    onSelectMode: (AppMode) -> Unit,
    onSelectMicRefineMode: (RefineMode) -> Unit,
    onSelectTextRefineMode: (RefineMode) -> Unit,
    onRequestMicStart: () -> Unit,
    onStopMic: () -> Unit,
    onCancelMic: () -> Unit,
    onRequestSysMicStart: () -> Unit,
    onStopSysMic: () -> Unit,
    onToggleSysMicMute: () -> Unit,
    onResumeOption: (Boolean) -> Unit,
    onUpdateSysMicOptions: (Boolean, Boolean, Boolean, Boolean, Boolean) -> Unit,
    onConnectUsbWired: () -> Unit,
    onTakeOcrPhoto: () -> Unit,
    onPickOcrImage: () -> Unit,
    onRequestSpeechStart: () -> Unit,
    onStopSpeech: () -> Unit,
    onDraftChange: (String) -> Unit,
    onAppendSymbol: (String) -> Unit,
    onSendDraft: () -> Unit,
    onClearDraft: () -> Unit,
    onOpenPairing: () -> Unit,
    onClosePairing: () -> Unit,
    onRequestQrScan: () -> Unit,
    onSubmitManualPair: (String, String, String, String) -> Unit,
    onReconnect: () -> Unit,
    onSearchLanPc: () -> Unit,
    onOpenUpdateAddr: () -> Unit,
    onCloseUpdateAddr: () -> Unit,
    onSubmitUpdateAddr: (String, String) -> Unit,
    onUnpair: () -> Unit,
    onOpenDiag: () -> Unit,
    onCloseDiag: () -> Unit,
    onClearDiag: () -> Unit,
    onOpenAppSettings: () -> Unit,
    onSendFromClipboard: () -> Unit,
    onPickFilesToSend: () -> Unit,
    onCopyTransferText: (String) -> Unit,
    onSaveTransfer: (TransferRecord) -> Unit,
    onShareTransfer: (TransferRecord) -> Unit,
    onOpenTransfer: (TransferRecord) -> Unit,
    onRetryTransfer: (String) -> Unit,
    onDeleteTransfer: (String) -> Unit,
    onClearTransfers: () -> Unit,
    onOpenUpdateDialog: () -> Unit,
    onCloseUpdateDialog: () -> Unit,
    onCheckUpdate: () -> Unit,
    onDownloadUpdate: () -> Unit,
    onInstallDownloadedUpdate: () -> Unit,
    onExportMigration: (String) -> Unit,
    onImportMigration: (String) -> Unit,
    onSelectSubjectMode: (SubjectMode) -> Unit,
    onSelectFormulaFormat: (FormulaOutputFormat) -> Unit,
    onApplySubjectTransform: () -> Unit,
    onRestoreDraftRaw: () -> Unit,
    onClipboardCategoryChange: (ClipboardCategory) -> Unit,
    onClipboardSearchChange: (String) -> Unit,
    onClipboardToggleFavorite: (String) -> Unit,
    onClipboardTogglePinned: (String) -> Unit,
    onClipboardDeleteIds: (Set<String>) -> Unit,
    onClipboardResendEntry: (ClipboardEntry) -> Unit,
    onClipboardSaveImage: (ClipboardEntry) -> Unit,
    onClipboardPauseSync: (Long) -> Unit,
    onClipboardResumeSync: () -> Unit,
    onClipboardToggleSensitive: (Boolean) -> Unit,
    onClipboardToggleDirections: (Boolean, Boolean) -> Unit,
    onClipboardToggleNotif: (Boolean) -> Unit,
    onClipboardToggleOverlay: (Boolean) -> Unit,
    onClipboardClearKeepFav: () -> Unit,
    onClipboardCleanCache: () -> Unit
) {
    val modes = listOf(AppMode.MIC, AppMode.SYSTEM_MIC, AppMode.TEXT, AppMode.CLIPBOARD, AppMode.TRANSFER)
    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        bottomBar = {
            NavigationBar(containerColor = Color.White, tonalElevation = 0.dp) {
                modes.forEach { page ->
                    val symbol = when (page) {
                        AppMode.MIC -> Icons.Default.Mic
                        AppMode.SYSTEM_MIC -> Icons.Default.HeadsetMic
                        AppMode.TEXT -> Icons.Default.EditNote
                        AppMode.CLIPBOARD -> Icons.Default.ContentPaste
                        AppMode.TRANSFER -> Icons.Default.SwapHoriz
                    }
                    NavigationBarItem(
                        selected = state.mode == page, onClick = { onSelectMode(page) },
                        icon = { Icon(symbol, contentDescription = null) },
                        label = { Text(if (page == AppMode.TEXT) "AI 草稿" else page.shortLabel, maxLines = 1) }
                    )
                }
            }
        }
    ) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .imePadding()
                .verticalScroll(androidx.compose.runtime.key(state.mode) { rememberScrollState() })
                .padding(horizontal = 16.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Image(painterResource(R.drawable.saydra_icon), null, Modifier.size(36.dp))
                Spacer(Modifier.width(10.dp))
                Text("Saydra Link", fontSize = 22.sp, fontWeight = FontWeight.Bold, modifier = Modifier.weight(1f))
                Text(if (state.mode == AppMode.TEXT) "AI 草稿" else state.mode.shortLabel, color = MaterialTheme.colorScheme.primary, fontWeight = FontWeight.Medium)
            }
            ConnectionHeaderCard(
                state = state,
                onOpenPairing = onOpenPairing,
                onReconnect = onReconnect,
                onConnectUsbWired = onConnectUsbWired,
                onSearchLanPc = onSearchLanPc,
                onOpenUpdateAddr = onOpenUpdateAddr,
                onUnpair = onUnpair,
                onOpenDiag = onOpenDiag,
                onOpenUpdateDialog = onOpenUpdateDialog
            )

            // 发现新版本或待安装更新时的顶部轻提示条（绝不打断录音或传文件）
            when (val u = state.updateState) {
                is AppUpdateState.Available -> {
                    WarningCard(
                        title = "发现 Saydra Link 新版本 v${u.release.versionName}",
                        body = "从独立 HTTPS 发布源应用内下载并交给系统确认安装，保留配对与草稿。",
                        actionLabel = "查看 / 更新",
                        onAction = onOpenUpdateDialog
                    )
                }
                is AppUpdateState.ReadyToInstall -> {
                    WarningCard(
                        title = "新版本 v${u.release.versionName} 已下载就绪",
                        body = u.deferredReason ?: "校验通过，点击即可交给系统确认安装（无需重新扫码）。",
                        actionLabel = if (u.deferredReason != null) "查看状态" else "立即安装",
                        onAction = if (u.deferredReason != null) onOpenUpdateDialog else onInstallDownloadedUpdate
                    )
                }
                else -> Unit
            }

            if (state.storageWarning != null) {
                WarningCard(title = "凭据存储提醒", body = state.storageWarning)
            }

            if (state.awaitingResume) {
                WarningCard(
                    title = "等待恢复通用麦",
                    body = "30 秒内重新连接原电脑后会继续供音，退到后台将取消。",
                    actionLabel = "取消恢复",
                    onAction = onStopSysMic
                )
            }
            if (state.sysMicStreaming && state.mode != AppMode.SYSTEM_MIC) {
                Surface(color = Color(0xFFEFF6FF), shape = RoundedCornerShape(12.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Icon(
                            if (state.sysMicMuted) Icons.Default.MicOff else Icons.Default.HeadsetMic,
                            contentDescription = null, tint = Color(0xFF1D4ED8)
                        )
                        Spacer(Modifier.width(8.dp))
                        Text(
                            if (state.sysMicMuted) "通用麦已静音" else "通用麦正在向电脑供音",
                            modifier = Modifier.weight(1f), fontSize = 13.sp
                        )
                        TextButton(onClick = onStopSysMic) { Text("停止通用麦") }
                    }
                }
            }

            if (state.micPermissionDeniedHint != null) {
                WarningCard(
                    title = "需要麦克风权限",
                    body = state.micPermissionDeniedHint,
                    actionLabel = "前往系统设置",
                    onAction = onOpenAppSettings
                )
            }

            when (state.mode) {
                AppMode.MIC -> MicModePane(
                    state = state,
                    onSelectRefineMode = onSelectMicRefineMode,
                    onStart = onRequestMicStart,
                    onStop = onStopMic,
                    onCancel = onCancelMic
                )
                AppMode.SYSTEM_MIC -> SystemMicModePane(
                    state = state,
                    onStart = onRequestSysMicStart,
                    onStop = onStopSysMic,
                    onToggleMute = onToggleSysMicMute,
                    onResumeOption = onResumeOption,
                    onUpdateOptions = onUpdateSysMicOptions
                )
                AppMode.TEXT -> TextModePane(
                    state = state,
                    onSelectRefineMode = onSelectTextRefineMode,
                    onSelectSubjectMode = onSelectSubjectMode,
                    onSelectFormulaFormat = onSelectFormulaFormat,
                    onApplySubjectTransform = onApplySubjectTransform,
                    onRestoreDraftRaw = onRestoreDraftRaw,
                    onStartSpeech = onRequestSpeechStart,
                    onStopSpeech = onStopSpeech,
                    onDraftChange = onDraftChange,
                    onAppendSymbol = onAppendSymbol,
                    onSendDraft = onSendDraft,
                    onClearDraft = onClearDraft
                )
                AppMode.CLIPBOARD -> ClipboardPane(
                    state = state,
                    onSendCurrentClipboard = onSendFromClipboard,
                    onCopyText = onCopyTransferText,
                    onCategoryChange = onClipboardCategoryChange,
                    onSearchChange = onClipboardSearchChange,
                    onToggleFavorite = onClipboardToggleFavorite,
                    onTogglePinned = onClipboardTogglePinned,
                    onDeleteIds = onClipboardDeleteIds,
                    onResendEntry = onClipboardResendEntry,
                    onSaveImage = onClipboardSaveImage,
                    onPauseSync = onClipboardPauseSync,
                    onResumeSync = onClipboardResumeSync,
                    onToggleSensitiveFilter = onClipboardToggleSensitive,
                    onToggleSyncDirections = onClipboardToggleDirections,
                    onToggleQuickNotification = onClipboardToggleNotif,
                    onToggleFloatingOverlay = onClipboardToggleOverlay,
                    onClearHistoryKeepFav = onClipboardClearKeepFav,
                    onCleanImageCache = onClipboardCleanCache
                )
                AppMode.TRANSFER -> TransferModePane(
                    state = state,
                    onSendFromClipboard = onSendFromClipboard,
                    onPickFilesToSend = onPickFilesToSend,
                    onTakeOcrPhoto = onTakeOcrPhoto,
                    onPickOcrImage = onPickOcrImage,
                    onCopyTextToPhone = onCopyTransferText,
                    onSaveToPublic = onSaveTransfer,
                    onShareFile = onShareTransfer,
                    onOpenFile = onOpenTransfer,
                    onRetryTransfer = onRetryTransfer,
                    onDeleteTransfer = onDeleteTransfer,
                    onClearTransfers = onClearTransfers
                )
            }

            Text(
                text = "当前模式：${state.mode.label} · 复用一次配对 · 局域网 TLS 1.3 加密直连",
                style = MaterialTheme.typography.bodySmall,
                color = Color(0xFF6B7280),
                modifier = Modifier.padding(top = 4.dp, bottom = 12.dp)
            )
        }
    }

    if (state.showPairingDialog) {
        PairingDialog(
            busy = state.pairingBusy,
            error = state.pairingError,
            canDismiss = state.pairedHost != null,
            onDismiss = onClosePairing,
            onScanQr = onRequestQrScan,
            onSubmitManual = onSubmitManualPair
        )
    }

    if (state.showUpdateAddrDialog && state.pairedHost != null) {
        UpdateAddressDialog(
            currentIp = state.pairedHost!!.activeIp,
            currentPort = state.pairedHost!!.port.toString(),
            pcName = state.pairedHost!!.pcName,
            busy = state.updateAddrBusy,
            error = state.updateAddrError,
            onDismiss = onCloseUpdateAddr,
            onSubmit = onSubmitUpdateAddr
        )
    }

    if (state.showDiagDialog) {
        DiagLogDialog(
            lines = state.diagLines,
            onDismiss = onCloseDiag,
            onClear = onClearDiag
        )
    }

    if (state.showUpdateDialog) {
        UpdateAndMigrationDialog(
            updateState = state.updateState,
            migrationBanner = state.migrationBanner,
            onDismiss = onCloseUpdateDialog,
            onCheckUpdate = onCheckUpdate,
            onDownloadUpdate = onDownloadUpdate,
            onInstallDownloaded = onInstallDownloadedUpdate,
            onExportMigration = onExportMigration,
            onImportMigration = onImportMigration
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ConnectionHeaderCard(
    state: AppUiState,
    onOpenPairing: () -> Unit,
    onReconnect: () -> Unit,
    onConnectUsbWired: () -> Unit,
    onSearchLanPc: () -> Unit,
    onOpenUpdateAddr: () -> Unit,
    onUnpair: () -> Unit,
    onOpenDiag: () -> Unit,
    onOpenUpdateDialog: () -> Unit
) {
    var expanded by rememberSaveable { mutableStateOf(false) }
    val host = state.pairedHost
    val (dotColor, title, subtitle) = when (val auth = state.authState) {
        PairedAuthState.Unpaired -> Triple(
            Color(0xFF9CA3AF),
            "尚未配对电脑",
            "请点击右侧「配对」扫码或手动连接"
        )
        is PairedAuthState.ExplicitlyRevoked -> Triple(
            Color(0xFFDC2626),
            "授权已被撤销：${auth.host.pcName}",
            auth.reason
        )
        is PairedAuthState.IdentityChanged -> Triple(
            Color(0xFFD97706),
            "电脑身份有变化：${auth.host.pcName}",
            auth.reason
        )
        is PairedAuthState.Authorized -> when (val c = state.connectionState) {
            is ConnectionState.Connected -> Triple(
                Color(0xFF16A34A),
                "已连接：${c.pcName}",
                "${c.ip}:${c.port} · 局域网直连"
            )
            is ConnectionState.Connecting -> Triple(
                Color(0xFFD97706),
                "正在重连：${auth.host.pcName}",
                "${c.hostLabel}${if (c.attempt > 0) "（第 ${c.attempt + 1} 次）" else ""}"
            )
            is ConnectionState.Discovering -> Triple(
                Color(0xFF2563EB),
                "正在局域网搜索：${c.pcName}",
                "按既有证书身份核对新 IP（无需重新扫码）"
            )
            is ConnectionState.Disconnected -> Triple(
                Color(0xFFDC2626),
                "已记住电脑：${auth.host.pcName}（未连接）",
                "${c.category.label} · ${c.reason}"
            )
            ConnectionState.Idle -> Triple(
                Color(0xFF6B7280),
                "已记住电脑：${auth.host.pcName}",
                "${auth.host.activeIp}:${auth.host.port}"
            )
        }
    }

    Card(
        colors = CardDefaults.cardColors(containerColor = Color.White),
        shape = RoundedCornerShape(16.dp),
        elevation = CardDefaults.cardElevation(defaultElevation = 1.dp)
    ) {
        Column(modifier = Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.weight(1f)) {
                    Box(modifier = Modifier.size(10.dp).clip(CircleShape).background(dotColor))
                    Spacer(Modifier.width(10.dp))
                    Column {
                        Text(title, fontWeight = FontWeight.SemiBold, fontSize = 15.sp, color = Color(0xFF111827))
                        Text(subtitle, fontSize = 12.sp, color = Color(0xFF6B7280))
                    }
                }
                if (host == null || state.authState is PairedAuthState.ExplicitlyRevoked) {
                    FilledTonalButton(onClick = onOpenPairing) {
                        Icon(Icons.Default.Link, contentDescription = null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(4.dp))
                        Text("配对")
                    }
                } else if (state.connectionState is ConnectionState.Connected) {
                    TextButton(onClick = { expanded = !expanded }) { Text(if (expanded) "收起" else "管理") }
                }
            }

            // 已配对但未连上时：优先留在重连界面，提供重连、DHCP 搜索、改地址复用原授权，不强迫重新扫码
            if (host != null && (expanded || state.connectionState !is ConnectionState.Connected)) {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp)
                ) {
                    if (state.connectionState !is ConnectionState.Connected) {
                        FilledTonalButton(onClick = onReconnect) {
                            Icon(Icons.Default.Refresh, contentDescription = null, modifier = Modifier.size(15.dp))
                            Spacer(Modifier.width(4.dp))
                            Text("重新连接", fontSize = 12.sp)
                        }
                        OutlinedButton(onClick = onConnectUsbWired) {
                            Text("USB直连(127.0.0.1)", fontSize = 12.sp)
                        }
                        OutlinedButton(onClick = onSearchLanPc) {
                            Icon(Icons.Default.Search, contentDescription = null, modifier = Modifier.size(15.dp))
                            Spacer(Modifier.width(4.dp))
                            Text("搜原电脑", fontSize = 12.sp)
                        }
                        OutlinedButton(onClick = onOpenUpdateAddr) {
                            Text("改地址(复用授权)", fontSize = 12.sp)
                        }
                    }
                    TextButton(onClick = onOpenUpdateDialog) {
                        Icon(Icons.Default.SystemUpdate, contentDescription = null, modifier = Modifier.size(14.dp))
                        Spacer(Modifier.width(3.dp))
                        Text(
                            if (state.updateState is AppUpdateState.Available || state.updateState is AppUpdateState.ReadyToInstall) "有更新" else "更新/迁移",
                            fontSize = 12.sp
                        )
                    }
                    TextButton(onClick = onOpenDiag) {
                        Text("诊断日志", fontSize = 12.sp)
                    }
                    TextButton(onClick = onOpenPairing) {
                        Text("换电脑", fontSize = 12.sp)
                    }
                    TextButton(onClick = onUnpair) {
                        Text("解除配对", fontSize = 12.sp, color = Color(0xFFDC2626))
                    }
                }
            } else {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    TextButton(onClick = onOpenUpdateDialog) {
                        Icon(Icons.Default.SystemUpdate, contentDescription = null, modifier = Modifier.size(14.dp))
                        Spacer(Modifier.width(4.dp))
                        Text("检查更新 / 导入迁移包", fontSize = 12.sp)
                    }
                }
            }
        }
    }
}

@Composable
private fun RefineModePicker(
    selected: RefineMode,
    refineReady: Boolean,
    refineModelLabel: String,
    enabled: Boolean = true,
    onSelect: (RefineMode) -> Unit
) {
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        SingleChoiceSegmentedButtonRow(modifier = Modifier.fillMaxWidth()) {
            val opts = listOf(RefineMode.RAW, RefineMode.AI)
            opts.forEachIndexed { idx, opt ->
                SegmentedButton(
                    selected = selected == opt,
                    enabled = enabled,
                    onClick = { onSelect(opt) },
                    shape = SegmentedButtonDefaults.itemShape(index = idx, count = opts.size)
                ) {
                    Text(
                        text = if (opt == RefineMode.RAW) "原样输出（默认）" else "AI 润色",
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium
                    )
                }
            }
        }
        val hint = when {
            selected == RefineMode.RAW -> "当前：原样输出，不调用大模型。"
            refineReady -> "当前：AI 润色（${refineModelLabel.ifBlank { "电脑端已配置大模型" }}），去口头禅与补标点，保留题号/数字/公式/否定词；失败自动输出原文。"
            else -> "当前：AI 润色（电脑尚未配置大模型，将自动按原文输出；可在电脑「设置 → 模型服务」配置）。"
        }
        Text(text = hint, fontSize = 11.sp, color = Color(0xFF4B5563))
    }
}

@Composable
private fun MicModePane(
    state: AppUiState,
    onSelectRefineMode: (RefineMode) -> Unit,
    onStart: () -> Unit,
    onStop: () -> Unit,
    onCancel: () -> Unit
) {
    val connected = state.connectionState is ConnectionState.Connected

    if (connected && !state.pcHello.micSelected) {
        WarningCard(
            title = "电脑端尚未选择「手机麦克风（局域网）」",
            body = "请在 Windows Saydra Link「设置 → 音频 → 麦克风」中选择「手机麦克风（局域网）」，避免占用蓝牙耳机麦克风。"
        )
    }
    if (connected && state.pcHello.muteWhileDictating) {
        WarningCard(
            title = "电脑端「语音输入时静音」当前为开启状态",
            body = "如需一边戴蓝牙耳机听电脑播放、一边用手机说话，请在电脑端音频设置中关闭「语音输入时静音」。"
        )
    }

    Card(
        colors = CardDefaults.cardColors(containerColor = Color.White),
        shape = RoundedCornerShape(16.dp),
        elevation = CardDefaults.cardElevation(defaultElevation = 1.dp)
    ) {
        Column(modifier = Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Text("语音听写", fontWeight = FontWeight.SemiBold, fontSize = 15.sp, color = Color(0xFF111827))
            Text("实时发送 16 kHz 单声道音频给电脑 Saydra 识别上屏，默认不保存录音；此模式仅限前台使用。", fontSize = 12.sp, color = Color(0xFF6B7280))

            RefineModePicker(
                selected = state.micRefineMode,
                refineReady = state.pcHello.refineReady,
                refineModelLabel = state.pcHello.refineModelLabel,
                enabled = !state.micRecording && !state.micStarting,
                onSelect = onSelectRefineMode
            )

            LevelMeter(active = state.micRecording, level = state.micLevel, label = if (state.micRecording) "手机输入音量（收音中）" else "手机输入音量（待机）")

            Surface(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(12.dp),
                color = Color(0xFFF9FAFB),
                border = androidx.compose.foundation.BorderStroke(1.dp, Color(0xFFE5E7EB))
            ) {
                Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text("实时字幕 / 最近识别结果", fontSize = 11.sp, color = Color(0xFF6B7280))
                    val liveFull = state.partialSettled + state.partialTail
                    val display = when {
                        liveFull.isNotEmpty() -> liveFull
                        state.lastMicResult?.text?.isNotBlank() == true -> state.lastMicResult.text
                        state.sysMicStreaming -> "可用电脑快捷键并行听写。要在手机上开始录音，请先停止通用麦。"
                        else -> "点击下方「开始录音」后说话，电脑与此处将同步显示字幕。"
                    }
                    Text(
                        text = display,
                        fontSize = 15.sp,
                        color = if (liveFull.isNotEmpty() || state.lastMicResult?.text?.isNotBlank() == true) Color(0xFF111827) else Color(0xFF9CA3AF)
                    )
                }
            }

            if (state.micBanner != null) {
                Text(state.micBanner, fontSize = 13.sp, color = Color(0xFF1D4ED8))
            }

            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                if (!state.micRecording) {
                    Button(
                        onClick = onStart,
                        enabled = connected && !state.micStarting && !state.micWaitingResult && !state.sysMicStreaming,
                        modifier = Modifier.weight(1f).height(52.dp),
                        shape = RoundedCornerShape(14.dp)
                    ) {
                        if (state.micStarting || state.micWaitingResult) {
                            CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp, color = Color.White)
                            Spacer(Modifier.width(8.dp))
                            Text(if (state.micStarting) "正在启动…" else "等待出字…")
                        } else {
                            Icon(Icons.Default.Mic, contentDescription = null)
                            Spacer(Modifier.width(8.dp))
                            Text("开始录音", fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
                        }
                    }
                } else {
                    Button(
                        onClick = onStop,
                        colors = ButtonDefaults.buttonColors(containerColor = Color(0xFFDC2626)),
                        modifier = Modifier.weight(1f).height(52.dp),
                        shape = RoundedCornerShape(14.dp)
                    ) {
                        Icon(Icons.Default.Stop, contentDescription = null)
                        Spacer(Modifier.width(8.dp))
                        Text("停止并上屏", fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
                    }
                    OutlinedButton(onClick = onCancel, modifier = Modifier.height(52.dp), shape = RoundedCornerShape(14.dp)) {
                        Text("取消")
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SystemMicModePane(
    state: AppUiState,
    onStart: () -> Unit,
    onStop: () -> Unit,
    onToggleMute: () -> Unit,
    onResumeOption: (Boolean) -> Unit,
    onUpdateOptions: (Boolean, Boolean, Boolean, Boolean, Boolean) -> Unit
) {
    val connected = state.connectionState is ConnectionState.Connected

    if (connected && !state.pcHello.virtualMicReady) {
        WarningCard(
            title = "电脑端尚未配置虚拟音频输出端",
            body = "请在 Windows 端安装官方签名版 VB-CABLE，并在 Saydra Link「设置 → 音频 → 电脑通用麦克风」中选择写入端（如 CABLE Input）。游戏与会议软件继续用原耳机听声，录音端选 CABLE Output。"
        )
    }

    Card(
        colors = CardDefaults.cardColors(containerColor = Color.White),
        shape = RoundedCornerShape(16.dp),
        elevation = CardDefaults.cardElevation(defaultElevation = 1.dp)
    ) {
        Column(modifier = Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("通用麦克风", fontWeight = FontWeight.SemiBold, fontSize = 15.sp, color = Color(0xFF111827))
                Surface(color = Color(0xFFDCFCE7), shape = RoundedCornerShape(999.dp)) {
                    Text(
                        text = "Windows",
                        fontSize = 11.sp,
                        color = Color(0xFF166534),
                        modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp)
                    )
                }
            }
            Text(
                text = "切页和锁屏时持续供音，可从通知栏停止。按电脑快捷键可同时听写。",
                fontSize = 12.sp,
                color = Color(0xFF6B7280)
            )

            Surface(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(12.dp),
                color = Color(0xFFF9FAFB),
                border = androidx.compose.foundation.BorderStroke(1.dp, Color(0xFFE5E7EB))
            ) {
                Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text("电脑端虚拟音频路由", fontSize = 11.sp, color = Color(0xFF6B7280))
                    Text(
                        text = "写入端（播放端）：${state.pcHello.virtualMicSinkLabel.ifBlank { "未配置" }}",
                        fontSize = 13.sp,
                        color = Color(0xFF111827)
                    )
                    Text(
                        text = "游戏/软件选择（录音端）：${state.pcHello.virtualMicInputLabel.ifBlank { "CABLE Output（请先安装 VB-CABLE）" }}",
                        fontSize = 13.sp,
                        color = Color(0xFF1D4ED8)
                    )
                }
            }

            LevelMeter(
                active = state.sysMicStreaming && !state.sysMicMuted,
                level = state.sysMicLevel,
                label = when {
                    !state.sysMicStreaming -> "电脑通用麦克风（待机 · 电脑端静音）"
                    state.sysMicMuted -> "电脑通用麦克风（已静音发送）"
                    else -> "电脑通用麦克风（供音中）"
                }
            )

            if (state.sysMicBanner != null) {
                Text(state.sysMicBanner, fontSize = 13.sp, color = Color(0xFF1D4ED8))
            }

            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                if (!state.sysMicStreaming) {
                    Button(
                        onClick = onStart,
                        enabled = connected && state.pcHello.virtualMicReady,
                        modifier = Modifier.weight(1f).height(52.dp),
                        shape = RoundedCornerShape(14.dp)
                    ) {
                        Icon(Icons.Default.HeadsetMic, contentDescription = null)
                        Spacer(Modifier.width(8.dp))
                        Text("开始作为电脑麦克风", fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                    }
                } else {
                    Button(
                        onClick = onStop,
                        colors = ButtonDefaults.buttonColors(containerColor = Color(0xFFDC2626)),
                        modifier = Modifier.weight(1f).height(52.dp),
                        shape = RoundedCornerShape(14.dp)
                    ) {
                        Icon(Icons.Default.Stop, contentDescription = null)
                        Spacer(Modifier.width(8.dp))
                        Text("停止供音", fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
                    }
                    OutlinedButton(
                        onClick = onToggleMute,
                        modifier = Modifier.height(52.dp),
                        shape = RoundedCornerShape(14.dp)
                    ) {
                        Icon(
                            if (state.sysMicMuted) Icons.Default.MicOff else Icons.Default.Mic,
                            contentDescription = null,
                            modifier = Modifier.size(18.dp)
                        )
                        Spacer(Modifier.width(4.dp))
                        Text(if (state.sysMicMuted) "取消静音" else "静音")
                    }
                }
            }

            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("短暂断线后恢复供音", fontWeight = FontWeight.Medium)
                    Text("仅在前台，30 秒内连回同一台电脑时生效", fontSize = 12.sp, color = Color(0xFF526861))
                }
                Switch(checked = state.resumeOnReconnect, onCheckedChange = onResumeOption)
            }
            var advanced by rememberSaveable { mutableStateOf(false) }
            Text("收音场景", fontWeight = FontWeight.SemiBold)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                val current = listOf(state.sysMicHd48k, state.sysMicAdpcm, state.sysMicAec, state.sysMicNs, state.sysMicAgc)
                for ((title, flags) in micScenes) {
                    FilterChip(
                        selected = current == flags, enabled = !state.sysMicStreaming,
                        onClick = { onUpdateOptions(flags[0], flags[1], flags[2], flags[3], flags[4]) },
                        label = { Text(title) }
                    )
                }
                TextButton(onClick = { advanced = !advanced }) { Text(if (advanced) "收起参数" else "自定义") }
            }
            if (advanced) {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp)
                ) {
                    FilterChip(
                        selected = state.sysMicHd48k,
                        enabled = !state.sysMicStreaming,
                        onClick = { onUpdateOptions(!state.sysMicHd48k, state.sysMicAdpcm, state.sysMicAec, state.sysMicNs, state.sysMicAgc) },
                        label = { Text(if (state.sysMicHd48k) "48kHz 高清宽频(20ms)" else "16kHz 标准语音", fontSize = 11.sp) }
                    )
                    FilterChip(
                        selected = state.sysMicAdpcm,
                        enabled = !state.sysMicStreaming,
                        onClick = { onUpdateOptions(state.sysMicHd48k, !state.sysMicAdpcm, state.sysMicAec, state.sysMicNs, state.sysMicAgc) },
                        label = { Text("ADPCM 抗弱网省流", fontSize = 11.sp) }
                    )
                    FilterChip(
                        selected = state.sysMicAec,
                        enabled = !state.sysMicStreaming,
                        onClick = { onUpdateOptions(state.sysMicHd48k, state.sysMicAdpcm, !state.sysMicAec, state.sysMicNs, state.sysMicAgc) },
                        label = { Text("回声消除 AEC", fontSize = 11.sp) }
                    )
                    FilterChip(
                        selected = state.sysMicNs,
                        enabled = !state.sysMicStreaming,
                        onClick = { onUpdateOptions(state.sysMicHd48k, state.sysMicAdpcm, state.sysMicAec, !state.sysMicNs, state.sysMicAgc) },
                        label = { Text("智能降噪 NS", fontSize = 11.sp) }
                    )
                    FilterChip(
                        selected = state.sysMicAgc,
                        enabled = !state.sysMicStreaming,
                        onClick = { onUpdateOptions(state.sysMicHd48k, state.sysMicAdpcm, state.sysMicAec, state.sysMicNs, !state.sysMicAgc) },
                        label = { Text("自动增益 AGC", fontSize = 11.sp) }
                    )
                }

            }

        }
    }
}

@Composable
private fun LevelMeter(active: Boolean, level: Float, label: String) {
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(label, fontSize = 12.sp, color = Color(0xFF4B5563))
        Row(
            modifier = Modifier.fillMaxWidth().height(20.dp),
            horizontalArrangement = Arrangement.spacedBy(4.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            val bars = 16
            for (i in 0 until bars) {
                val lit = active && (level * bars > i)
                val barColor = when {
                    !lit -> Color(0xFFE5E7EB)
                    i >= 12 -> Color(0xFFEF4444)
                    i >= 8 -> Color(0xFFF59E0B)
                    else -> Color(0xFF22C55E)
                }
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .height(if (lit) 18.dp else 10.dp)
                        .clip(RoundedCornerShape(4.dp))
                        .background(barColor)
                )
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun TextModePane(
    state: AppUiState,
    onSelectRefineMode: (RefineMode) -> Unit,
    onSelectSubjectMode: (SubjectMode) -> Unit,
    onSelectFormulaFormat: (FormulaOutputFormat) -> Unit,
    onApplySubjectTransform: () -> Unit,
    onRestoreDraftRaw: () -> Unit,
    onStartSpeech: () -> Unit,
    onStopSpeech: () -> Unit,
    onDraftChange: (String) -> Unit,
    onAppendSymbol: (String) -> Unit,
    onSendDraft: () -> Unit,
    onClearDraft: () -> Unit
) {
    val connected = state.connectionState is ConnectionState.Connected

    Card(
        colors = CardDefaults.cardColors(containerColor = Color.White),
        shape = RoundedCornerShape(16.dp),
        elevation = CardDefaults.cardElevation(defaultElevation = 1.dp)
    ) {
        Column(modifier = Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text("AI 对话草稿", fontWeight = FontWeight.SemiBold, fontSize = 15.sp, color = Color(0xFF111827))
            Text(if (state.sysMicStreaming) "可以继续编辑和发送文字。使用手机系统听写前，请先停止通用麦。" else "使用手机自身听写或键盘编辑文本，点击「发到电脑」后才将纯文字传给 Windows 写入当前输入框，不自动回车。", fontSize = 12.sp, color = Color(0xFF6B7280))

            RefineModePicker(
                selected = state.textRefineMode,
                refineReady = state.pcHello.refineReady,
                refineModelLabel = state.pcHello.refineModelLabel,
                enabled = !state.textSending,
                onSelect = onSelectRefineMode
            )

            // v0.5.0 学科模式与输出格式快切条（与电脑端共享规则库，记住上次选择）
            Text("学科模式（听写或点击「本地学科转换」立即生效）", fontSize = 12.sp, color = Color(0xFF4B5563))
            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                SubjectMode.entries.forEach { subj ->
                    FilterChip(
                        selected = state.subjectMode == subj,
                        onClick = { onSelectSubjectMode(subj) },
                        label = { Text(subj.shortLabel, fontSize = 12.sp) }
                    )
                }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                FormulaOutputFormat.entries.forEach { fmt ->
                    FilterChip(
                        selected = state.formulaFormat == fmt,
                        onClick = { onSelectFormulaFormat(fmt) },
                        label = { Text(fmt.shortLabel, fontSize = 11.sp) }
                    )
                }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(
                    onClick = onApplySubjectTransform,
                    enabled = state.draftText.isNotBlank()
                ) {
                    Text("本地学科转换", fontSize = 12.sp)
                }
                if (state.lastDraftRaw.isNotEmpty() && state.lastDraftRaw != state.draftText) {
                    TextButton(onClick = onRestoreDraftRaw) {
                        Text("恢复原文", fontSize = 12.sp)
                    }
                }
            }

            if (!state.speechAvailable && state.speechAvailabilityHint.isNotBlank()) {
                WarningCard(title = "系统听写服务不可用", body = state.speechAvailabilityHint)
            }

            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                if (!state.speechListening) {
                    FilledTonalButton(onClick = onStartSpeech, enabled = state.speechAvailable && !state.sysMicStreaming, modifier = Modifier.weight(1f)) {
                        Icon(Icons.Default.Mic, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("手机语音听写（写入草稿）")
                    }
                } else {
                    Button(
                        onClick = onStopSpeech,
                        colors = ButtonDefaults.buttonColors(containerColor = Color(0xFFDC2626)),
                        modifier = Modifier.weight(1f)
                    ) {
                        Icon(Icons.Default.Stop, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("结束手机听写")
                    }
                }
            }

            if (state.speechPartial.isNotEmpty()) {
                Text("听写实时预览：${state.speechPartial}", fontSize = 13.sp, color = Color(0xFF059669))
            }

            OutlinedTextField(
                value = state.draftText,
                onValueChange = onDraftChange,
                label = { Text("待发送文字草稿（切换模式/断线自动保留）") },
                placeholder = { Text("可点上方手机听写，或直接用输入法语音键盘/手动编辑，支持 X²、S²、- 与多行换行…") },
                minLines = 5,
                maxLines = 10,
                modifier = Modifier.fillMaxWidth()
            )

            DraftTools(state.draftText, !state.textSending && !state.speechListening, onDraftChange)

            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                listOf("X²", "S²", "²", "³", "-", "±", "√", "=").forEach { sym ->
                    AssistChip(onClick = { onAppendSymbol(sym) }, label = { Text(sym) })
                }
                AssistChip(onClick = { onAppendSymbol("\n") }, label = { Text("换行 ↵") })
            }

            if (state.textBanner != null) {
                Text(state.textBanner, fontSize = 13.sp, color = Color(0xFF1D4ED8))
            }

            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Button(
                    onClick = onSendDraft,
                    enabled = connected && state.draftText.isNotEmpty() && !state.textSending,
                    modifier = Modifier.weight(1f).height(50.dp),
                    shape = RoundedCornerShape(14.dp)
                ) {
                    if (state.textSending) {
                        CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp, color = Color.White)
                        Spacer(Modifier.width(8.dp))
                        Text("发送中…")
                    } else {
                        Icon(Icons.AutoMirrored.Filled.Send, contentDescription = null)
                        Spacer(Modifier.width(8.dp))
                        Text("发到电脑", fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
                    }
                }
                OutlinedButton(
                    onClick = onClearDraft,
                    enabled = state.draftText.isNotEmpty() && !state.textSending,
                    modifier = Modifier.height(50.dp),
                    shape = RoundedCornerShape(14.dp)
                ) {
                    Text("清空")
                }
            }
        }
    }
}

@Composable
private fun WarningCard(
    title: String,
    body: String,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(Color(0xFFFFFBEB))
            .border(1.dp, Color(0xFFFDE68A), RoundedCornerShape(12.dp))
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp)
    ) {
        Text(title, fontWeight = FontWeight.SemiBold, fontSize = 13.sp, color = Color(0xFF92400E))
        Text(body, fontSize = 12.sp, color = Color(0xFF78350F))
        if (actionLabel != null && onAction != null) {
            TextButton(onClick = onAction) { Text(actionLabel) }
        }
    }
}

@Composable
private fun PairingDialog(
    busy: Boolean,
    error: String?,
    canDismiss: Boolean,
    onDismiss: () -> Unit,
    onScanQr: () -> Unit,
    onSubmitManual: (String, String, String, String) -> Unit
) {
    var ip by remember { mutableStateOf("") }
    var port by remember { mutableStateOf("48765") }
    var code by remember { mutableStateOf("") }
    var shortFp by remember { mutableStateOf("") }

    AlertDialog(
        onDismissRequest = { if (canDismiss && !busy) onDismiss() },
        title = { Text("配对 Windows Saydra Link", fontWeight = FontWeight.SemiBold) },
        text = {
            Column(modifier = Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("请确保手机与电脑在同一 Wi-Fi，并在电脑 Saydra Link「设置 → 音频」开启局域网接收器后点击「配对新手机」。", fontSize = 12.sp, color = Color(0xFF4B5563))
                Button(onClick = onScanQr, enabled = !busy, modifier = Modifier.fillMaxWidth()) {
                    Icon(Icons.Default.QrCodeScanner, contentDescription = null)
                    Spacer(Modifier.width(8.dp))
                    Text("扫描电脑配对二维码（推荐）")
                }
                Text("或手动输入连接信息：", fontSize = 12.sp, fontWeight = FontWeight.Medium)
                OutlinedTextField(value = ip, onValueChange = { ip = it }, label = { Text("电脑局域网 IP") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(
                        value = port,
                        onValueChange = { port = it },
                        label = { Text("端口") },
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                        singleLine = true,
                        modifier = Modifier.weight(1f)
                    )
                    OutlinedTextField(
                        value = code,
                        onValueChange = { code = it },
                        label = { Text("6 位配对码") },
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                        singleLine = true,
                        modifier = Modifier.weight(1.3f)
                    )
                }
                OutlinedTextField(value = shortFp, onValueChange = { shortFp = it }, label = { Text("8 位证书短码（如 A1B2-C3D4）") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                if (error != null) Text(error, color = Color(0xFFDC2626), fontSize = 12.sp)
            }
        },
        confirmButton = {
            Button(
                onClick = { onSubmitManual(ip, port, code, shortFp) },
                enabled = !busy && ip.isNotBlank() && code.isNotBlank() && shortFp.isNotBlank()
            ) {
                if (busy) {
                    CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = Color.White)
                    Spacer(Modifier.width(6.dp))
                }
                Text("手动配对")
            }
        },
        dismissButton = if (canDismiss) {
            { TextButton(onClick = onDismiss, enabled = !busy) { Text("取消") } }
        } else null
    )
}

@Composable
private fun UpdateAddressDialog(
    currentIp: String,
    currentPort: String,
    pcName: String,
    busy: Boolean,
    error: String?,
    onDismiss: () -> Unit,
    onSubmit: (String, String) -> Unit
) {
    var ip by remember { mutableStateOf(currentIp) }
    var port by remember { mutableStateOf(currentPort) }

    AlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        title = { Text("更新电脑地址（复用原授权）", fontWeight = FontWeight.SemiBold) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(
                    text = "若路由器 DHCP 改变了「$pcName」的局域网 IP，可直接在此填写新地址；系统会用原证书指纹核验电脑身份并复用原授权，无需重新扫码。",
                    fontSize = 12.sp,
                    color = Color(0xFF4B5563)
                )
                OutlinedTextField(value = ip, onValueChange = { ip = it }, label = { Text("新局域网 IP") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                OutlinedTextField(
                    value = port,
                    onValueChange = { port = it },
                    label = { Text("端口（默认 48765）") },
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth()
                )
                if (error != null) Text(error, color = Color(0xFFDC2626), fontSize = 12.sp)
            }
        },
        confirmButton = {
            Button(onClick = { onSubmit(ip, port) }, enabled = !busy && ip.isNotBlank()) {
                if (busy) {
                    CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = Color.White)
                    Spacer(Modifier.width(6.dp))
                }
                Text("校验并重连")
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss, enabled = !busy) { Text("取消") }
        }
    )
}

@Composable
private fun DiagLogDialog(
    lines: List<String>,
    onDismiss: () -> Unit,
    onClear: () -> Unit
) {
    val clipboard = LocalClipboardManager.current
    val joined = if (lines.isEmpty()) "暂无诊断日志" else lines.joinToString("\n")
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("连接诊断日志（已脱敏）", fontWeight = FontWeight.SemiBold) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("仅记录断线类别、重试结果与配对状态，绝不包含凭据 Token 或音频内容。", fontSize = 11.sp, color = Color(0xFF6B7280))
                Surface(
                    modifier = Modifier.fillMaxWidth().heightIn(min = 120.dp, max = 320.dp),
                    color = Color(0xFFF3F4F6),
                    shape = RoundedCornerShape(8.dp)
                ) {
                    Text(
                        text = joined,
                        fontFamily = FontFamily.Monospace,
                        fontSize = 11.sp,
                        color = Color(0xFF1F2937),
                        modifier = Modifier.verticalScroll(rememberScrollState()).padding(10.dp)
                    )
                }
            }
        },
        confirmButton = {
            Button(onClick = { clipboard.setText(AnnotatedString(joined)) }) {
                Text("复制日志")
            }
        },
        dismissButton = {
            Row {
                TextButton(onClick = onClear) { Text("清空") }
                TextButton(onClick = onDismiss) { Text("关闭") }
            }
        }
    )
}
