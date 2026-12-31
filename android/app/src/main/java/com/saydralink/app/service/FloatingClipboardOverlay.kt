package com.saydralink.app.service

import android.content.Context
import android.content.Intent
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.provider.Settings
import android.view.Gravity
import android.view.WindowManager
import android.widget.TextView
import com.saydralink.app.MainActivity

/**
 * 可选轻悬浮球（默认关闭，不要求 Root，不使用无障碍权限）：
 * 点击后以最少操作进入前台自动读取当前手机剪贴板并发送给电脑。
 */
object FloatingClipboardOverlay {
    private var bubbleView: TextView? = null

    fun canDraw(context: Context): Boolean =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) Settings.canDrawOverlays(context) else true

    fun show(context: Context): Boolean {
        if (!canDraw(context)) return false
        if (bubbleView != null) return true
        val appCtx = context.applicationContext
        val wm = appCtx.getSystemService(Context.WINDOW_SERVICE) as? WindowManager ?: return false
        val tv = TextView(appCtx).apply {
            text = "发剪贴板"
            textSize = 11f
            setTextColor(0xFFFFFFFF.toInt())
            setPadding(24, 14, 24, 14)
            background = GradientDrawable().apply {
                setColor(0xDD2563EB.toInt())
                cornerRadius = 48f
            }
            setOnClickListener {
                val intent = Intent(appCtx, MainActivity::class.java).apply {
                    action = ClipboardQuickTileService.ACTION_QUICK_SEND_CLIPBOARD
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
                }
                runCatching { appCtx.startActivity(intent) }
            }
        }
        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        } else {
            @Suppress("DEPRECATION")
            WindowManager.LayoutParams.TYPE_PHONE
        }
        val lp = WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            type,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
            PixelFormat.TRANSLUCENT
        ).apply {
            gravity = Gravity.END or Gravity.CENTER_VERTICAL
            x = 16
            y = 120
        }
        return runCatching {
            wm.addView(tv, lp)
            bubbleView = tv
            true
        }.getOrDefault(false)
    }

    fun hide(context: Context) {
        val v = bubbleView ?: return
        val wm = context.applicationContext.getSystemService(Context.WINDOW_SERVICE) as? WindowManager
        runCatching { wm?.removeView(v) }
        bubbleView = null
    }
}
