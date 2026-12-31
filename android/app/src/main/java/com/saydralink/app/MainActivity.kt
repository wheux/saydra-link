package com.saydralink.app

import android.Manifest
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.ui.graphics.Color
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import com.saydralink.app.data.AppMode
import com.saydralink.app.data.ClipboardPrivacy
import com.saydralink.app.data.TransferRecord
import com.saydralink.app.network.AppUpdater
import com.saydralink.app.service.ClipboardQuickTileService
import com.saydralink.app.ui.AppController
import com.saydralink.app.ui.MainScreen
import com.saydralink.app.ui.PortraitCaptureActivity
import java.io.File

class MainActivity : ComponentActivity() {
    private lateinit var controller: AppController
    private var pendingMicAction: (() -> Unit)? = null
    private var pendingExportPassphrase: String? = null
    private var pendingImportPassphrase: String? = null
    private var pendingApkToInstall: File? = null
    private var pendingOcrPhotoUri: Uri? = null

    private val cameraPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        if (granted) {
            launchOcrCameraCapture()
        } else {
            Toast.makeText(this, "需要相机权限才能拍照识题", Toast.LENGTH_SHORT).show()
        }
    }

    private val takeOcrPictureLauncher = registerForActivityResult(
        ActivityResultContracts.TakePicture()
    ) { success ->
        val uri = pendingOcrPhotoUri
        pendingOcrPhotoUri = null
        if (success && uri != null) {
            controller.recognizeStemPhotoToPc(uri)
        }
    }

    private val pickOcrImageLauncher = registerForActivityResult(
        ActivityResultContracts.GetContent()
    ) { uri ->
        if (uri != null) {
            controller.recognizeStemPhotoToPc(uri)
        }
    }

    private val micPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        val action = pendingMicAction
        pendingMicAction = null
        if (granted) {
            controller.clearMicPermissionHint()
            action?.invoke()
        } else {
            val permanent = !ActivityCompat.shouldShowRequestPermissionRationale(this, Manifest.permission.RECORD_AUDIO)
            controller.onMicPermissionDenied(permanent)
        }
    }

    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { _ ->
        controller.startSystemMic()
    }

    private val qrScanLauncher = registerForActivityResult(ScanContract()) { result ->
        val raw = result.contents
        if (!raw.isNullOrBlank()) {
            controller.pairWithQrRaw(raw)
        }
    }

    private val pickFilesLauncher = registerForActivityResult(
        ActivityResultContracts.OpenMultipleDocuments()
    ) { uris ->
        if (uris.isNotEmpty()) {
            controller.sendFilesToPc(uris, source = "manual")
        }
    }

    private val exportMigrationLauncher = registerForActivityResult(
        ActivityResultContracts.CreateDocument("application/json")
    ) { uri ->
        val pass = pendingExportPassphrase
        pendingExportPassphrase = null
        if (uri == null || pass.isNullOrBlank()) return@registerForActivityResult
        val exported = controller.exportMigrationBundle(pass)
        if (exported.isFailure) {
            controller.setMigrationBanner("导出失败：${exported.exceptionOrNull()?.message}")
            return@registerForActivityResult
        }
        runCatching {
            contentResolver.openOutputStream(uri)?.use { out ->
                out.write(exported.getOrThrow().toByteArray(Charsets.UTF_8))
            } ?: error("无法写入目标文件")
        }.onSuccess {
            controller.setMigrationBanner("已导出加密迁移包（含配对与草稿），换签名重装后导入即可免扫码恢复")
            Toast.makeText(this, "迁移包导出成功", Toast.LENGTH_SHORT).show()
        }.onFailure { err ->
            controller.setMigrationBanner("保存迁移包失败：${err.message}")
        }
    }

    private val importMigrationLauncher = registerForActivityResult(
        ActivityResultContracts.OpenDocument()
    ) { uri ->
        val pass = pendingImportPassphrase
        pendingImportPassphrase = null
        if (uri == null || pass.isNullOrBlank()) return@registerForActivityResult
        runCatching {
            contentResolver.openInputStream(uri)?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }
                ?: error("无法读取迁移文件")
        }.onSuccess { json ->
            val res = controller.importMigrationBundle(json, pass)
            if (res.isSuccess) {
                Toast.makeText(this, "配对与草稿已恢复", Toast.LENGTH_SHORT).show()
            }
        }.onFailure { err ->
            controller.setMigrationBanner("读取迁移包失败：${err.message}")
        }
    }

    private val unknownSourcesLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) {
        val apk = pendingApkToInstall
        if (apk != null && apk.exists() && canInstallPackages()) {
            pendingApkToInstall = null
            launchSystemApkInstaller(apk)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        controller = AppController(this)
        controller.onRemoteStartRequested = { triggerId ->
            val granted = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
            if (granted) {
                controller.startMicRecording(triggerId)
            } else {
                controller.rejectRemoteStart(
                    triggerId,
                    "permission_denied",
                    "手机尚未授予 Saydra Link 麦克风权限，请在手机屏幕允许麦克风授权后再试"
                )
                ensureMicPermissionThen { controller.startMicRecording(null) }
            }
        }
        controller.onRequestInstallApk = { apkFile ->
            installApkWithPermissionCheck(apkFile)
        }

        lifecycle.addObserver(LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_START -> controller.onAppForegrounded()
                Lifecycle.Event.ON_STOP -> controller.onAppBackgrounded()
                else -> Unit
            }
        })

        // 处理外部相册/文件管理器「分享 → Saydra Link」冷启动
        handleIncomingShareIntent(intent)

        setContent {
            val scheme = lightColorScheme(
                primary = Color(0xFF175C50), onPrimary = Color.White,
                primaryContainer = Color(0xFFD5F3E9), onPrimaryContainer = Color(0xFF0E433A),
                secondaryContainer = Color(0xFFDFF2EB), onSecondaryContainer = Color(0xFF12493E),
                background = Color(0xFFF3F6F5), surface = Color.White,
                onSurface = Color(0xFF182826), outline = Color(0xFF889C96)
            )
            MaterialTheme(colorScheme = scheme) {
                val state by controller.state.collectAsState()
                MainScreen(
                    state = state,
                    onSelectMode = { controller.switchMode(it) },
                    onSelectMicRefineMode = { controller.setMicRefineMode(it) },
                    onSelectTextRefineMode = { controller.setTextRefineMode(it) },
                    onRequestMicStart = { ensureMicPermissionThen { controller.startMicRecording() } },
                    onStopMic = { controller.stopMicRecording() },
                    onCancelMic = { controller.cancelMicRecording("user_cancel") },
                    onRequestSysMicStart = { ensureMicPermissionThen { ensureNotificationThenStartSysMic() } },
                    onStopSysMic = { controller.stopSystemMic("user_stop") },
                    onToggleSysMicMute = { controller.toggleSystemMicMute() },
                    onResumeOption = controller::setResumeOption,
                    onUpdateSysMicOptions = { hd48k, adpcm, aec, ns, agc ->
                        controller.setSysMicOptions(hd48k, adpcm, aec, ns, agc)
                    },
                    onConnectUsbWired = { controller.connectUsbWired() },
                    onTakeOcrPhoto = { ensureCameraThenTakeOcrPhoto() },
                    onPickOcrImage = { pickOcrImageLauncher.launch("image/*") },
                    onRequestSpeechStart = { ensureMicPermissionThen { controller.startSystemSpeech() } },
                    onStopSpeech = { controller.stopSystemSpeech() },
                    onDraftChange = { controller.updateDraftText(it) },
                    onAppendSymbol = { controller.appendSymbolToDraft(it) },
                    onSendDraft = { controller.sendDraftToPc() },
                    onClearDraft = { controller.clearDraft() },
                    onOpenPairing = { controller.openPairingDialog() },
                    onClosePairing = { controller.closePairingDialog() },
                    onRequestQrScan = { launchQrScanner() },
                    onSubmitManualPair = { ip, port, code, fp -> controller.pairManually(ip, port, code, fp) },
                    onReconnect = { controller.reconnectNow() },
                    onSearchLanPc = { controller.searchSamePcOnLan() },
                    onOpenUpdateAddr = { controller.openUpdateAddrDialog() },
                    onCloseUpdateAddr = { controller.closeUpdateAddrDialog() },
                    onSubmitUpdateAddr = { ip, port -> controller.updateAddressKeepAuth(ip, port) },
                    onUnpair = { controller.unpairLocal() },
                    onOpenDiag = { controller.openDiagDialog() },
                    onCloseDiag = { controller.closeDiagDialog() },
                    onClearDiag = { controller.clearDiagLogs() },
                    onOpenAppSettings = { openSystemAppSettings() },
                    onSendFromClipboard = { readClipboardAndSendToPc() },
                    onPickFilesToSend = { pickFilesLauncher.launch(arrayOf("*/*")) },
                    onCopyTransferText = { copyTextToPhoneClipboard(it) },
                    onSaveTransfer = { controller.saveTransferToPublic(it) },
                    onShareTransfer = { shareTransferRecord(it) },
                    onOpenTransfer = { openTransferRecord(it) },
                    onRetryTransfer = { controller.retryTransfer(it) },
                    onDeleteTransfer = { controller.deleteTransfer(it) },
                    onClearTransfers = { controller.clearTransfers() },
                    onOpenUpdateDialog = { controller.openUpdateDialog() },
                    onCloseUpdateDialog = { controller.closeUpdateDialog() },
                    onCheckUpdate = { controller.checkForAppUpdate(silent = false) },
                    onDownloadUpdate = { controller.downloadAppUpdate() },
                    onInstallDownloadedUpdate = { controller.requestInstallDownloadedUpdate() },
                    onExportMigration = { pass ->
                        pendingExportPassphrase = pass
                        exportMigrationLauncher.launch("SaydraLink-migration.slbackup.json")
                    },
                    onImportMigration = { pass ->
                        pendingImportPassphrase = pass
                        importMigrationLauncher.launch(arrayOf("application/json", "text/plain", "*/*"))
                    },
                    onSelectSubjectMode = { controller.setSubjectMode(it) },
                    onSelectFormulaFormat = { controller.setFormulaFormat(it) },
                    onApplySubjectTransform = { controller.applySubjectTransformToDraft() },
                    onRestoreDraftRaw = { controller.restoreDraftRaw() },
                    onClipboardCategoryChange = { controller.setClipboardCategory(it) },
                    onClipboardSearchChange = { controller.setClipboardSearch(it) },
                    onClipboardToggleFavorite = { controller.toggleClipboardFavorite(it) },
                    onClipboardTogglePinned = { controller.toggleClipboardPinned(it) },
                    onClipboardDeleteIds = { controller.deleteClipboardEntries(it) },
                    onClipboardResendEntry = { controller.resendClipboardEntryToPc(it) },
                    onClipboardSaveImage = { controller.saveClipboardImageToGallery(it) },
                    onClipboardPauseSync = { controller.pauseClipboardSync(it) },
                    onClipboardResumeSync = { controller.resumeClipboardSync() },
                    onClipboardToggleSensitive = { controller.setClipboardSensitiveFilter(it) },
                    onClipboardToggleDirections = { pcToPhone, phoneToPc ->
                        controller.setClipboardSyncDirections(pcToPhone, phoneToPc)
                    },
                    onClipboardToggleNotif = { controller.setClipboardNotificationEnabled(it) },
                    onClipboardToggleOverlay = { enable ->
                        val ok = controller.setClipboardOverlayEnabled(enable)
                        if (enable && !ok && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                            val intent = Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:$packageName"))
                            runCatching { startActivity(intent) }
                        }
                    },
                    onClipboardClearKeepFav = { controller.clearClipboardHistoryKeepFavorites() },
                    onClipboardCleanCache = { controller.cleanClipboardImageCache() }
                )
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingShareIntent(intent)
    }

    override fun onDestroy() {
        super.onDestroy()
        controller.release()
    }

    private fun ensureCameraThenTakeOcrPhoto() {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            launchOcrCameraCapture()
        } else {
            cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
        }
    }

    private fun launchOcrCameraCapture() {
        runCatching {
            val dir = File(cacheDir, "transfers").apply { mkdirs() }
            val photoFile = File(dir, "ocr-capture-${System.currentTimeMillis()}.jpg")
            val uri = FileProvider.getUriForFile(this, "${packageName}.fileprovider", photoFile)
            pendingOcrPhotoUri = uri
            takeOcrPictureLauncher.launch(uri)
        }.onFailure { err ->
            Toast.makeText(this, "无法启动相机：${err.message}", Toast.LENGTH_SHORT).show()
        }
    }

    private fun handleIncomingShareIntent(intent: Intent?) {
        if (intent == null) return
        when (intent.action) {
            ClipboardQuickTileService.ACTION_QUICK_SEND_CLIPBOARD -> {
                controller.switchMode(AppMode.CLIPBOARD)
                window.decorView.postDelayed({ readClipboardAndSendToPc() }, 250L)
            }
            Intent.ACTION_SEND -> {
                val streamUri = getParcelableUriExtra(intent, Intent.EXTRA_STREAM)
                if (streamUri != null) {
                    controller.sendFilesToPc(listOf(streamUri), source = "share")
                } else {
                    val text = intent.getStringExtra(Intent.EXTRA_TEXT)
                    if (!text.isNullOrBlank()) {
                        controller.switchMode(com.saydralink.app.data.AppMode.TRANSFER)
                        controller.sendTransferTextToPc(text, source = "share")
                    }
                }
            }
            Intent.ACTION_SEND_MULTIPLE -> {
                val uris = getParcelableUriListExtra(intent, Intent.EXTRA_STREAM)
                if (uris.isNotEmpty()) {
                    controller.sendFilesToPc(uris, source = "share")
                }
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun getParcelableUriExtra(intent: Intent, key: String): Uri? {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(key, Uri::class.java)
        } else {
            intent.getParcelableExtra(key)
        }
    }

    @Suppress("DEPRECATION")
    private fun getParcelableUriListExtra(intent: Intent, key: String): List<Uri> {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableArrayListExtra(key, Uri::class.java) ?: emptyList()
        } else {
            intent.getParcelableArrayListExtra<Uri>(key) ?: emptyList()
        }
    }

    private fun readClipboardAndSendToPc() {
        val cm = getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        val clip = cm?.primaryClip
        if (clip == null || clip.itemCount == 0) {
            controller.setTransferBanner("手机剪贴板为空，请先复制文字或图片后再点发送")
            return
        }
        // 尊重 Android 13+ 系统敏感剪贴板标记（密码管理器/敏感字段）
        if (controller.state.value.clipboardSensitiveFilter && ClipboardPrivacy.isSystemMarkedSensitive(clip.description)) {
            controller.setTransferBanner("系统已将该剪贴板内容标记为敏感内容，已自动跳过发送与历史记录")
            Toast.makeText(this, "已跳过系统敏感剪贴板内容", Toast.LENGTH_SHORT).show()
            return
        }
        val item = clip.getItemAt(0)
        val uri = item.uri
        if (uri != null) {
            controller.sendFilesToPc(listOf(uri), source = "clipboard")
            return
        }
        val text = item.coerceToText(this)?.toString()
        if (text.isNullOrEmpty()) {
            controller.setTransferBanner("当前剪贴板没有可发送的文字")
            return
        }
        controller.sendTransferTextToPc(text, source = "clipboard")
    }

    private fun copyTextToPhoneClipboard(text: String) {
        val cm = getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
        cm.setPrimaryClip(ClipData.newPlainText("Saydra Link", text))
        controller.setTransferBanner("已复制到手机剪贴板，可切换到微信直接粘贴")
        Toast.makeText(this, "已复制，可去微信粘贴", Toast.LENGTH_SHORT).show()
    }

    private fun shareTransferRecord(rec: TransferRecord) {
        val path = rec.localPath
        if (path.isNullOrBlank() || !File(path).exists()) {
            Toast.makeText(this, "本地文件不存在，请先重试下载", Toast.LENGTH_SHORT).show()
            return
        }
        val intent = controller.transferStore.buildShareIntent(
            localFile = File(path),
            mimeType = rec.mimeType ?: "*/*",
            chooserTitle = "分享到微信或其他应用"
        )
        runCatching { startActivity(intent) }
            .onFailure { Toast.makeText(this, "无法打开系统分享面板：${it.message}", Toast.LENGTH_SHORT).show() }
    }

    private fun openTransferRecord(rec: TransferRecord) {
        val path = rec.localPath
        if (path.isNullOrBlank() || !File(path).exists()) {
            Toast.makeText(this, "本地文件不存在", Toast.LENGTH_SHORT).show()
            return
        }
        val intent = controller.transferStore.buildOpenIntent(File(path), rec.mimeType ?: "*/*")
        runCatching { startActivity(intent) }
            .onFailure { Toast.makeText(this, "未找到可打开此文件的应用，可尝试点击「分享」", Toast.LENGTH_SHORT).show() }
    }

    private fun canInstallPackages(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            packageManager.canRequestPackageInstalls()
        } else {
            true
        }
    }

    private fun installApkWithPermissionCheck(apkFile: File) {
        if (!apkFile.exists()) {
            Toast.makeText(this, "安装包缓存不存在，请重新下载", Toast.LENGTH_SHORT).show()
            return
        }
        if (!canInstallPackages() && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            pendingApkToInstall = apkFile
            Toast.makeText(this, "请先允许 Saydra Link 安装应用更新", Toast.LENGTH_LONG).show()
            val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES).apply {
                data = Uri.parse("package:$packageName")
            }
            runCatching { unknownSourcesLauncher.launch(intent) }
            return
        }
        launchSystemApkInstaller(apkFile)
    }

    private fun launchSystemApkInstaller(apkFile: File) {
        val intent = AppUpdater.buildInstallApkIntent(this, apkFile)
        runCatching { startActivity(intent) }
            .onFailure { Toast.makeText(this, "调起系统安装器失败：${it.message}", Toast.LENGTH_LONG).show() }
    }

    private fun ensureMicPermissionThen(onGranted: () -> Unit) {
        val granted = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        if (granted) {
            onGranted()
        } else {
            pendingMicAction = onGranted
            micPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
        }
    }

    private fun ensureNotificationThenStartSysMic() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val ok = ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
            if (!ok) {
                notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                return
            }
        }
        controller.startSystemMic()
    }

    private fun launchQrScanner() {
        val options = ScanOptions().apply {
            setCaptureActivity(PortraitCaptureActivity::class.java)
            setDesiredBarcodeFormats(ScanOptions.QR_CODE)
            setPrompt("将电脑 Saydra Link 配对二维码置于框内")
            setBeepEnabled(false)
            setOrientationLocked(true)
        }
        qrScanLauncher.launch(options)
    }

    private fun openSystemAppSettings() {
        val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
            data = Uri.fromParts("package", packageName, null)
        }
        runCatching { startActivity(intent) }
    }
}
