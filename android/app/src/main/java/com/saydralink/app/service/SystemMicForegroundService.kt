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
import androidx.core.app.NotificationCompat
import com.saydralink.app.MainActivity

/**
 * 「电脑通用麦克风」模式专属前台服务：
 * - 锁屏或切到后台时保持稳定采集，同时在通知栏展示清晰可见的录音状态与一键「停止收音」按钮。
 * - 仅在通用麦克风模式启动，停止/切模式/断线/撤销授权时立刻停止并清除通知。
 */
class SystemMicForegroundService : Service() {

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            onStopFromNotification?.invoke()
            stopSelfSafely()
            return START_NOT_STICKY
        }

        val pcName = intent?.getStringExtra(EXTRA_PC_NAME).orEmpty().ifBlank { "Windows 电脑" }
        ensureChannel()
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

    override fun onDestroy() {
        super.onDestroy()
        stopForeground(STOP_FOREGROUND_REMOVE)
    }

    private fun stopSelfSafely() {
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
            .setContentText("正在向 $pcName 供音（供其他 Windows 程序使用，锁屏不中断）")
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
