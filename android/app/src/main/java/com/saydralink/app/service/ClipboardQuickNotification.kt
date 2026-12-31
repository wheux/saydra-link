package com.saydralink.app.service

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.widget.Toast
import androidx.core.app.NotificationCompat
import com.saydralink.app.MainActivity
import com.saydralink.app.data.ClipboardDbHelper

/**
 * 通知栏快捷入口（可选开启）：
 * - 按钮 1「发剪贴板到电脑」：拉起前台立即发送（遵守 Android 10+ 剪贴板焦点策略）
 * - 按钮 2「复制电脑最新内容」：直接把本地 SQLite 中电脑最新同步文字写入手机剪贴板
 */
object ClipboardQuickNotification {
    private const val CHANNEL_ID = "saydra_clipboard_quick"
    private const val NOTIF_ID = 48770

    fun show(context: Context, latestPreview: String?) {
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val ch = NotificationChannel(
                CHANNEL_ID,
                "万能剪贴板快捷入口",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "提供通知栏快速发送手机剪贴板与一键复制电脑最新内容"
                setShowBadge(false)
            }
            nm.createNotificationChannel(ch)
        }

        val sendIntent = Intent(context, MainActivity::class.java).apply {
            action = ClipboardQuickTileService.ACTION_QUICK_SEND_CLIPBOARD
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        }
        val sendPi = PendingIntent.getActivity(
            context,
            2051,
            sendIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val copyIntent = Intent(context, ClipboardQuickActionReceiver::class.java).apply {
            action = ClipboardQuickTileService.ACTION_COPY_LATEST_FROM_PC
        }
        val copyPi = PendingIntent.getBroadcast(
            context,
            2052,
            copyIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val contentText = if (!latestPreview.isNullOrBlank()) {
            "电脑最新：${latestPreview.replace('\n', ' ').take(40)}"
        } else {
            "点「发剪贴板」最少步骤发送到电脑"
        }

        val notif = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_menu_share)
            .setContentTitle("Saydra Link 万能剪贴板")
            .setContentText(contentText)
            .setOngoing(true)
            .setSilent(true)
            .setContentIntent(sendPi)
            .addAction(0, "发剪贴板到电脑", sendPi)
            .addAction(0, "复制电脑最新", copyPi)
            .build()

        runCatching { nm.notify(NOTIF_ID, notif) }
    }

    fun hide(context: Context) {
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        nm.cancel(NOTIF_ID)
    }
}

class ClipboardQuickActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        if (intent?.action != ClipboardQuickTileService.ACTION_COPY_LATEST_FROM_PC) return
        val db = ClipboardDbHelper(context.applicationContext)
        val latest = db.latestFromPc()?.text
        db.close()
        if (latest.isNullOrEmpty()) {
            Toast.makeText(context, "暂无电脑同步过来的文字", Toast.LENGTH_SHORT).show()
            return
        }
        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        cm?.setPrimaryClip(ClipData.newPlainText("Saydra Link", latest))
        Toast.makeText(context, "已复制电脑最新同步内容", Toast.LENGTH_SHORT).show()
    }
}
