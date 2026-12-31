package com.saydralink.app.service

import android.app.PendingIntent
import android.content.Intent
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import com.saydralink.app.MainActivity

/**
 * Android 快捷设置磁贴（Quick Settings Tile）：
 * 由于 Android 10+ 系统严格限制后台读取剪贴板，本磁贴不做虚假后台读取，
 * 而是通过最少一次点击直接拉起前台触发「读取当前剪贴板并发送到电脑」。
 */
class ClipboardQuickTileService : TileService() {
    override fun onStartListening() {
        super.onStartListening()
        qsTile?.apply {
            state = Tile.STATE_INACTIVE
            label = "发剪贴板到电脑"
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                subtitle = "Saydra Link"
            }
            updateTile()
        }
    }

    override fun onClick() {
        super.onClick()
        val intent = Intent(this, MainActivity::class.java).apply {
            action = ACTION_QUICK_SEND_CLIPBOARD
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            val pi = PendingIntent.getActivity(
                this,
                2050,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            startActivityAndCollapse(pi)
        } else {
            @Suppress("DEPRECATION")
            startActivityAndCollapse(intent)
        }
    }

    companion object {
        const val ACTION_QUICK_SEND_CLIPBOARD = "com.saydralink.app.ACTION_QUICK_SEND_CLIPBOARD"
        const val ACTION_COPY_LATEST_FROM_PC = "com.saydralink.app.ACTION_COPY_LATEST_FROM_PC"
    }
}
