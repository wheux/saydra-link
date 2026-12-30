package com.saydralink.app

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import com.saydralink.app.ui.AppController
import com.saydralink.app.ui.MainScreen
import com.saydralink.app.ui.PortraitCaptureActivity

class MainActivity : ComponentActivity() {
    private lateinit var controller: AppController
    private var pendingMicAction: (() -> Unit)? = null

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
        // 通知权限无论是否允许都不阻塞启动通用麦克风，但允许后可在通知栏看到常驻录音提示与停止按钮
        controller.startSystemMic()
    }

    private val qrScanLauncher = registerForActivityResult(ScanContract()) { result ->
        val raw = result.contents
        if (!raw.isNullOrBlank()) {
            controller.pairWithQrRaw(raw)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        controller = AppController(this)
        controller.onRemoteStartRequested = {
            ensureMicPermissionThen { controller.startMicRecording() }
        }

        lifecycle.addObserver(LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_START -> controller.onAppForegrounded()
                Lifecycle.Event.ON_STOP -> controller.onAppBackgrounded()
                else -> Unit
            }
        })

        setContent {
            MaterialTheme {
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
                    onOpenAppSettings = { openSystemAppSettings() }
                )
            }
        }
    }

    override fun onDestroy() {
        super.onDestroy()
        controller.release()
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
