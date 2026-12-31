package com.saydralink.app.ui

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.Base64
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.OpenInNew
import androidx.compose.material.icons.filled.AttachFile
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.ContentPasteGo
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.Image
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Share
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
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
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.saydralink.app.data.ConnectionState
import com.saydralink.app.data.TransferDirection
import com.saydralink.app.data.TransferKind
import com.saydralink.app.data.TransferRecord
import com.saydralink.app.data.TransferStatus
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun TransferModePane(
    state: AppUiState,
    onSendFromClipboard: () -> Unit,
    onPickFilesToSend: () -> Unit,
    onTakeOcrPhoto: () -> Unit,
    onPickOcrImage: () -> Unit,
    onCopyTextToPhone: (String) -> Unit,
    onSaveToPublic: (TransferRecord) -> Unit,
    onShareFile: (TransferRecord) -> Unit,
    onOpenFile: (TransferRecord) -> Unit,
    onRetryTransfer: (String) -> Unit,
    onDeleteTransfer: (String) -> Unit,
    onClearTransfers: () -> Unit
) {
    val connected = state.connectionState is ConnectionState.Connected
    var previewRecord by remember { mutableStateOf<TransferRecord?>(null) }

    Card(
        colors = CardDefaults.cardColors(containerColor = Color.White),
        shape = RoundedCornerShape(16.dp),
        elevation = CardDefaults.cardElevation(defaultElevation = 1.dp)
    ) {
        Column(
            modifier = Modifier.fillMaxWidth().padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text("剪贴板与互传", fontWeight = FontWeight.SemiBold, fontSize = 15.sp, color = Color(0xFF111827))
                    Text(
                        text = if (state.pcHello.clipboardSyncEnabled) {
                            "电脑剪贴板同步已开启：复制文字和截图将自动出现在下方"
                        } else {
                            "可在电脑「剪贴板与互传」开启同步；也可从相册/文件管理器点「分享 → Saydra Link」"
                        },
                        fontSize = 12.sp,
                        color = Color(0xFF6B7280)
                    )
                }
                if (state.transfers.isNotEmpty()) {
                    TextButton(onClick = onClearTransfers) {
                        Text("清空", fontSize = 12.sp)
                    }
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                Button(
                    onClick = onSendFromClipboard,
                    enabled = state.pairedHost != null,
                    modifier = Modifier.weight(1f)
                ) {
                    Icon(Icons.Default.ContentPasteGo, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(6.dp))
                    Text("从剪贴板发送", fontSize = 13.sp, maxLines = 1)
                }
                FilledTonalButton(
                    onClick = onPickFilesToSend,
                    enabled = state.pairedHost != null,
                    modifier = Modifier.weight(1f)
                ) {
                    Icon(Icons.Default.AttachFile, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(6.dp))
                    Text("选文件发电脑", fontSize = 13.sp, maxLines = 1)
                }
            }

            // v0.6.0 拍题 / 截图 OCR + 数理化生 LaTeX 公式识别一键直传电脑
            Surface(
                color = Color(0xFFF5F3FF),
                shape = RoundedCornerShape(12.dp),
                modifier = Modifier.fillMaxWidth()
            ) {
                Column(
                    modifier = Modifier.fillMaxWidth().padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Text(
                        text = "拍题 / 选图识数理化公式 → 直传电脑光标处",
                        fontWeight = FontWeight.SemiBold,
                        fontSize = 13.sp,
                        color = Color(0xFF4C1D95)
                    )
                    Text(
                        text = "自动提取题干与 LaTeX 公式（不擅自解题），直接输入电脑当前 AI 对话框或笔记软件。",
                        fontSize = 11.sp,
                        color = Color(0xFF5B21B6)
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        Button(
                            onClick = onTakeOcrPhoto,
                            enabled = connected && !state.ocrBusy,
                            modifier = Modifier.weight(1f)
                        ) {
                            Text(if (state.ocrBusy) "识别中…" else "拍照识题直传", fontSize = 12.sp, maxLines = 1)
                        }
                        OutlinedButton(
                            onClick = onPickOcrImage,
                            enabled = connected && !state.ocrBusy,
                            modifier = Modifier.weight(1f)
                        ) {
                            Icon(Icons.Default.Image, contentDescription = null, modifier = Modifier.size(15.dp))
                            Spacer(Modifier.width(4.dp))
                            Text("相册选题目", fontSize = 12.sp, maxLines = 1)
                        }
                    }
                    if (!state.ocrBanner.isNullOrBlank()) {
                        Text(state.ocrBanner, fontSize = 11.sp, color = Color(0xFF1D4ED8))
                    }
                    if (state.lastOcrText.isNotBlank()) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Text(
                                text = state.lastOcrText,
                                fontSize = 11.sp,
                                color = Color(0xFF111827),
                                maxLines = 3,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f)
                            )
                            TextButton(onClick = { onCopyTextToPhone(state.lastOcrText) }) {
                                Text("复制", fontSize = 11.sp)
                            }
                        }
                    }
                }
            }

            if (!connected && state.pairedHost != null) {
                Text(
                    "提示：当前未连上电脑，发送将自动加入队列并在重连后继续。",
                    fontSize = 12.sp,
                    color = Color(0xFFD97706)
                )
            }

            if (!state.transferBanner.isNullOrBlank()) {
                Surface(
                    color = Color(0xFFEFF6FF),
                    shape = RoundedCornerShape(10.dp),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Text(
                        text = state.transferBanner,
                        fontSize = 12.sp,
                        color = Color(0xFF1D4ED8),
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp)
                    )
                }
            }
        }
    }

    if (state.transfers.isEmpty()) {
        Card(
            colors = CardDefaults.cardColors(containerColor = Color.White),
            shape = RoundedCornerShape(16.dp)
        ) {
            Column(
                modifier = Modifier.fillMaxWidth().padding(20.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                Text("暂无接收或发送记录", fontWeight = FontWeight.Medium, color = Color(0xFF374151))
                Text(
                    "支持电脑复制文字/截图自动推送、手机从剪贴板发送、相册/文件管理器分享，以及图片、PDF、ZIP 双向互传。",
                    fontSize = 12.sp,
                    color = Color(0xFF6B7280)
                )
            }
        }
    } else {
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            state.transfers.forEach { rec ->
                TransferRecordCard(
                    rec = rec,
                    onCopyText = { rec.text?.let(onCopyTextToPhone) },
                    onPreviewImage = { previewRecord = rec },
                    onSave = { onSaveToPublic(rec) },
                    onShare = { onShareFile(rec) },
                    onOpen = { onOpenFile(rec) },
                    onRetry = { onRetryTransfer(rec.id) },
                    onDelete = { onDeleteTransfer(rec.id) }
                )
            }
        }
    }

    val previewing = previewRecord
    if (previewing != null) {
        ImagePreviewDialog(
            record = previewing,
            onDismiss = { previewRecord = null },
            onSave = { onSaveToPublic(previewing) },
            onShare = { onShareFile(previewing) }
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun TransferRecordCard(
    rec: TransferRecord,
    onCopyText: () -> Unit,
    onPreviewImage: () -> Unit,
    onSave: () -> Unit,
    onShare: () -> Unit,
    onOpen: () -> Unit,
    onRetry: () -> Unit,
    onDelete: () -> Unit
) {
    val isIncoming = rec.direction == TransferDirection.PC_TO_PHONE
    val progress = if (rec.size > 0L) (rec.transferredBytes.toFloat() / rec.size.toFloat()).coerceIn(0f, 1f) else 0f
    val pct = (progress * 100).toInt()
    val timeText = remember(rec.createdAt) {
        SimpleDateFormat("MM-dd HH:mm:ss", Locale.US).format(Date(rec.createdAt))
    }

    Card(
        colors = CardDefaults.cardColors(containerColor = Color.White),
        shape = RoundedCornerShape(14.dp),
        elevation = CardDefaults.cardElevation(defaultElevation = 1.dp)
    ) {
        Column(
            modifier = Modifier.fillMaxWidth().padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                    BadgePill(
                        text = if (isIncoming) "电脑 → 手机" else "手机 → 电脑",
                        bg = if (isIncoming) Color(0xFFDBEAFE) else Color(0xFFDCFCE7),
                        fg = if (isIncoming) Color(0xFF1D4ED8) else Color(0xFF15803D)
                    )
                    BadgePill(
                        text = when (rec.kind) {
                            TransferKind.TEXT -> if (rec.source == "clipboard") "剪贴板文字" else "文字"
                            TransferKind.IMAGE -> if (rec.source == "clipboard") "电脑截图" else "图片"
                            TransferKind.FILE -> guessFileTypeTag(rec.fileName)
                        },
                        bg = Color(0xFFF3F4F6),
                        fg = Color(0xFF374151)
                    )
                    when (rec.status) {
                        TransferStatus.DONE -> Text("已完成", fontSize = 11.sp, color = Color(0xFF15803D))
                        TransferStatus.PENDING -> Text("等待传输", fontSize = 11.sp, color = Color(0xFFD97706))
                        TransferStatus.TRANSFERRING -> Text("$pct%", fontSize = 11.sp, color = Color(0xFF2563EB))
                        TransferStatus.ERROR -> Text("失败", fontSize = 11.sp, color = Color(0xFFDC2626))
                    }
                }
                Text(timeText, fontSize = 11.sp, color = Color(0xFF9CA3AF))
            }

            if (rec.kind == TransferKind.TEXT) {
                Surface(
                    color = Color(0xFFF9FAFB),
                    shape = RoundedCornerShape(10.dp),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Text(
                        text = rec.text.orEmpty(),
                        fontSize = 14.sp,
                        color = Color(0xFF111827),
                        maxLines = 8,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.padding(10.dp)
                    )
                }
            } else {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    if (rec.kind == TransferKind.IMAGE) {
                        val thumb = remember(rec.localPath, rec.previewDataUrl) {
                            loadThumbnailBitmap(rec.localPath, rec.previewDataUrl, 240)
                        }
                        if (thumb != null) {
                            Image(
                                bitmap = thumb.asImageBitmap(),
                                contentDescription = rec.fileName ?: "图片",
                                contentScale = ContentScale.Crop,
                                modifier = Modifier
                                    .size(64.dp)
                                    .clip(RoundedCornerShape(8.dp))
                                    .clickable { onPreviewImage() }
                            )
                        } else {
                            Box(
                                modifier = Modifier
                                    .size(64.dp)
                                    .clip(RoundedCornerShape(8.dp))
                                    .background(Color(0xFFF3F4F6)),
                                contentAlignment = Alignment.Center
                            ) {
                                Icon(Icons.Default.Image, contentDescription = null, tint = Color(0xFF9CA3AF))
                            }
                        }
                    }
                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        Text(
                            text = rec.fileName ?: "未命名文件",
                            fontWeight = FontWeight.Medium,
                            fontSize = 14.sp,
                            color = Color(0xFF111827),
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis
                        )
                        Text(
                            text = buildString {
                                append(formatFileSize(rec.size))
                                if (rec.status == TransferStatus.TRANSFERRING) {
                                    append(" · 已传 ${formatFileSize(rec.transferredBytes)} ($pct%)")
                                }
                            },
                            fontSize = 12.sp,
                            color = Color(0xFF6B7280)
                        )
                        if (rec.status == TransferStatus.TRANSFERRING || rec.status == TransferStatus.PENDING) {
                            LinearProgressIndicator(
                                progress = { if (rec.status == TransferStatus.PENDING) 0.05f else progress.coerceAtLeast(0.05f) },
                                modifier = Modifier.fillMaxWidth().height(5.dp).clip(RoundedCornerShape(4.dp))
                            )
                        }
                    }
                }
            }

            if (!rec.error.isNullOrBlank()) {
                Text(rec.error, fontSize = 12.sp, color = Color(0xFFDC2626))
            }

            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp)
            ) {
                if (rec.kind == TransferKind.TEXT && !rec.text.isNullOrEmpty()) {
                    FilledTonalButton(onClick = onCopyText) {
                        Icon(Icons.Default.ContentCopy, contentDescription = null, modifier = Modifier.size(15.dp))
                        Spacer(Modifier.width(4.dp))
                        Text("复制", fontSize = 12.sp)
                    }
                }
                val hasLocal = !rec.localPath.isNullOrBlank() && File(rec.localPath).exists()
                if (rec.kind == TransferKind.IMAGE && (hasLocal || !rec.previewDataUrl.isNullOrBlank())) {
                    OutlinedButton(onClick = onPreviewImage) {
                        Text("预览", fontSize = 12.sp)
                    }
                }
                if (rec.kind != TransferKind.TEXT && isIncoming && rec.status == TransferStatus.DONE && hasLocal) {
                    OutlinedButton(onClick = onSave) {
                        Icon(Icons.Default.Download, contentDescription = null, modifier = Modifier.size(15.dp))
                        Spacer(Modifier.width(4.dp))
                        Text(if (rec.kind == TransferKind.IMAGE) "保存相册" else "存到下载", fontSize = 12.sp)
                    }
                    FilledTonalButton(onClick = onShare) {
                        Icon(Icons.Default.Share, contentDescription = null, modifier = Modifier.size(15.dp))
                        Spacer(Modifier.width(4.dp))
                        Text(if (rec.kind == TransferKind.IMAGE) "分享到微信" else "分享", fontSize = 12.sp)
                    }
                    if (rec.kind == TransferKind.FILE) {
                        OutlinedButton(onClick = onOpen) {
                            Icon(Icons.AutoMirrored.Filled.OpenInNew, contentDescription = null, modifier = Modifier.size(15.dp))
                            Spacer(Modifier.width(4.dp))
                            Text("打开", fontSize = 12.sp)
                        }
                    }
                }
                if (rec.status == TransferStatus.ERROR || rec.status == TransferStatus.PENDING) {
                    Button(onClick = onRetry) {
                        Icon(Icons.Default.Refresh, contentDescription = null, modifier = Modifier.size(15.dp))
                        Spacer(Modifier.width(4.dp))
                        Text("重试", fontSize = 12.sp)
                    }
                }
                TextButton(onClick = onDelete) {
                    Icon(Icons.Default.Delete, contentDescription = null, modifier = Modifier.size(15.dp), tint = Color(0xFF6B7280))
                    Spacer(Modifier.width(2.dp))
                    Text("删除", fontSize = 12.sp, color = Color(0xFF6B7280))
                }
            }
        }
    }
}

@Composable
private fun ImagePreviewDialog(
    record: TransferRecord,
    onDismiss: () -> Unit,
    onSave: () -> Unit,
    onShare: () -> Unit
) {
    val bmp = remember(record.localPath, record.previewDataUrl) {
        loadThumbnailBitmap(record.localPath, record.previewDataUrl, 1280)
    }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Text(record.fileName ?: "图片预览", maxLines = 1, overflow = TextOverflow.Ellipsis, fontSize = 16.sp)
        },
        text = {
            if (bmp != null) {
                Image(
                    bitmap = bmp.asImageBitmap(),
                    contentDescription = record.fileName,
                    contentScale = ContentScale.Fit,
                    modifier = Modifier.fillMaxWidth().heightIn(max = 420.dp).clip(RoundedCornerShape(8.dp))
                )
            } else {
                Text("图片正在加载或本地文件已删除")
            }
        },
        confirmButton = {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (!record.localPath.isNullOrBlank() && File(record.localPath).exists()) {
                    TextButton(onClick = onSave) { Text("保存相册") }
                    Button(onClick = onShare) { Text("分享到微信") }
                }
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("关闭") }
        }
    )
}

@Composable
private fun BadgePill(text: String, bg: Color, fg: Color) {
    Surface(color = bg, shape = RoundedCornerShape(999.dp)) {
        Text(
            text = text,
            fontSize = 11.sp,
            fontWeight = FontWeight.Medium,
            color = fg,
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp)
        )
    }
}

private fun guessFileTypeTag(name: String?): String {
    val lower = (name ?: "").lowercase()
    return when {
        lower.endsWith(".pdf") -> "PDF"
        lower.endsWith(".zip") || lower.endsWith(".7z") || lower.endsWith(".rar") -> "ZIP"
        else -> "文件"
    }
}

private fun formatFileSize(bytes: Long): String {
    if (bytes <= 0L) return "0 B"
    if (bytes < 1024L) return "$bytes B"
    if (bytes < 1024L * 1024L) return String.format(Locale.US, "%.1f KB", bytes / 1024.0)
    return String.format(Locale.US, "%.2f MB", bytes / (1024.0 * 1024.0))
}

private fun loadThumbnailBitmap(localPath: String?, dataUrl: String?, maxEdge: Int): Bitmap? {
    return runCatching {
        if (!localPath.isNullOrBlank() && File(localPath).exists()) {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeFile(localPath, bounds)
            val maxDim = maxOf(bounds.outWidth, bounds.outHeight).coerceAtLeast(1)
            var sample = 1
            while (maxDim / sample > maxEdge) sample *= 2
            BitmapFactory.decodeFile(localPath, BitmapFactory.Options().apply { inSampleSize = sample })
        } else if (!dataUrl.isNullOrBlank() && dataUrl.contains(",")) {
            val b64 = dataUrl.substringAfter(",")
            val bytes = Base64.decode(b64, Base64.DEFAULT)
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
        } else {
            null
        }
    }.getOrNull()
}
