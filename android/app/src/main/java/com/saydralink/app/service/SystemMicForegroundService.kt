package com.saydralink.app.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import com.saydralink.app.MainActivity

/**
 * 「电脑通用麦克风」模式专属前台服务：
 * - 修复风险 10：持有带安全超时上限的 PARTIAL_WAKE_LOCK 防止锁屏 CPU 休眠断流；
 *   在停止、划掉后台任务（onTaskRemoved）或服务销毁（onDestroy）时必定释放 WakeLock 与麦克风回调。
 */
class SystemMicForegroundService : Service() {

    private var wakeLock: PowerManager.WakeLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            onStopFromNotification?.invoke()
            stopSelfSafely()
            return START_NOT_STICKY
        }

        val pcName = intent?.getStringExtra(EXTRA_PC_NAME).orEmpty().ifBlank { "Windows 电脑" }
        ensureChannel()
        acquireWakeLock()
        val notification = buildNotification(pcName)
        runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
                )
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
        }
        return START_NOT_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        super.onTaskRemoved(rootIntent)
        // 用户从最近任务划掉应用时及时回调停麦并释放所有系统资源
        onStopFromNotification?.invoke()
        stopSelfSafely()
    }

    override fun onDestroy() {
        releaseWakeLock()
        runCatching { stopForeground(STOP_FOREGROUND_REMOVE) }
        super.onDestroy()
    }

    private fun acquireWakeLock() {
        runCatching {
            if (wakeLock?.isHeld == true) return
            val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "SaydraLink:SystemMicLock").apply {
                setReferenceCounted(false)
                // 单次最长持有 2 小时安全兜底，避免异常时永久耗电
                acquire(2L * 60L * 60L * 1000L)
            }
        }
    }

    private fun releaseWakeLock() {
        runCatching {
            val wl = wakeLock
            wakeLock = null
            if (wl != null && wl.isHeld) wl.release()
        }
    }

    private fun stopSelfSafely() {
        releaseWakeLock()
        runCatching { stopForeground(STOP_FOREGROUND_REMOVE) }
        stopSelf()
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (mgr.getNotificationChannel(CHANNEL_ID) == null) {
                val ch = NotificationChannel(
                    CHANNEL_ID,
                    "电脑通用麦克风收音状态",
                    NotificationManager.IMPORTANCE_LOW
                ).apply {
                    description = "在手机作为 Windows 系统麦克风期间持续显示可见录音提示"
                    setShowBadge(false)
                }
                mgr.createNotificationChannel(ch)
            }
        }
    }

    private fun buildNotification(pcName: String): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val openPending = PendingIntent.getActivity(
            this,
            1,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val stopIntent = Intent(this, SystemMicForegroundService::class.java).apply {
            action = ACTION_STOP
        }
        val stopPending = PendingIntent.getService(
            this,
            2,
            stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle("Saydra Link · 电脑通用麦克风收音中")
            .setContentText("正在向 $pcName 供音（锁屏不中断，点击按钮可随时停止）")
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(openPending)
            .addAction(android.R.drawable.ic_media_pause, "停止收音", stopPending)
            .build()
    }

    companion object {
        private const val CHANNEL_ID = "saydra_link_system_mic"
        private const val NOTIFICATION_ID = 48765
        const val ACTION_START = "com.saydralink.app.action.START_SYSTEM_MIC"
        const val ACTION_STOP = "com.saydralink.app.action.STOP_SYSTEM_MIC"
        const val EXTRA_PC_NAME = "pc_name"

        @Volatile
        var onStopFromNotification: (() -> Unit)? = null

        fun start(context: Context, pcName: String) {
            val intent = Intent(context.applicationContext, SystemMicForegroundService::class.java).apply {
                action = ACTION_START
                putExtra(EXTRA_PC_NAME, pcName)
            }
            runCatching {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    context.applicationContext.startForegroundService(intent)
                } else {
                    context.applicationContext.startService(intent)
                }
            }
        }

        fun stop(context: Context) {
            runCatching {
                context.applicationContext.stopService(
                    Intent(context.applicationContext, SystemMicForegroundService::class.java)
                )
            }
        }
    }
}
