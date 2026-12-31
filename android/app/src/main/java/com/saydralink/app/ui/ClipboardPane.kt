package com.saydralink.app.ui

import android.graphics.BitmapFactory
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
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
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.PushPin
import androidx.compose.material.icons.filled.SaveAlt
import androidx.compose.material.icons.filled.Star
import androidx.compose.material.icons.filled.StarBorder
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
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
import com.saydralink.app.data.ClipboardCategory
import com.saydralink.app.data.ClipboardEntry
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

private fun fmtClipTime(ts: Long): String =
    SimpleDateFormat("MM-dd HH:mm", Locale.getDefault()).format(Date(ts))

private fun fmtClipBytes(bytes: Long): String = when {
    bytes < 1024L -> "$bytes B"
    bytes < 1024L * 1024L -> String.format(Locale.US, "%.1f KB", bytes / 1024.0)
    else -> String.format(Locale.US, "%.2f MB", bytes / (1024.0 * 1024.0))
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ClipboardPane(
    state: AppUiState,
    onSendCurrentClipboard: () -> Unit,
    onCopyText: (String) -> Unit,
    onCategoryChange: (ClipboardCategory) -> Unit,
    onSearchChange: (String) -> Unit,
    onToggleFavorite: (String) -> Unit,
    onTogglePinned: (String) -> Unit,
    onDeleteIds: (Set<String>) -> Unit,
    onResendEntry: (ClipboardEntry) -> Unit,
    onSaveImage: (ClipboardEntry) -> Unit,
    onPauseSync: (Long) -> Unit,
    onResumeSync: () -> Unit,
    onToggleSensitiveFilter: (Boolean) -> Unit,
    onToggleSyncDirections: (Boolean, Boolean) -> Unit,
    onToggleQuickNotification: (Boolean) -> Unit,
    onToggleFloatingOverlay: (Boolean) -> Unit,
    onClearHistoryKeepFav: () -> Unit,
    onCleanImageCache: () -> Unit
) {
    var selectedIds by remember { mutableStateOf(setOf<String>()) }
    var previewEntry by remember { mutableStateOf<ClipboardEntry?>(null) }
    var showAdvanced by remember { mutableStateOf(false) }

    val isPaused = state.clipboardPausedUntil == -1L ||
        (state.clipboardPausedUntil > 0L && System.currentTimeMillis() < state.clipboardPausedUntil)

    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        // 顶部快捷动作：遵守 Android 10+ 后台剪贴板限制，前台一键读取发送 + 一键复制电脑最新
        Card(
            modifier = Modifier.fillMaxWidth(),
            colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface)
        ) {
            Column(
                modifier = Modifier.padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                Text("万能剪贴板", fontWeight = FontWeight.Bold, fontSize = 16.sp)
                Text(
                    "遵守 Android 后台剪贴板隐私限制：可通过下方按钮、下拉快捷设置磁贴、通知栏入口或系统分享菜单快速互传。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )

                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
                    Button(
                        onClick = onSendCurrentClipboard,
                        modifier = Modifier.weight(1f)
                    ) {
                        Icon(Icons.AutoMirrored.Filled.Send, contentDescription = null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("发送当前剪贴板", fontSize = 12.sp)
                    }
                    OutlinedButton(
                        onClick = { state.latestPcClipText?.let(onCopyText) },
                        enabled = !state.latestPcClipText.isNullOrEmpty(),
                        modifier = Modifier.weight(1f)
                    ) {
                        Icon(Icons.Default.ContentCopy, contentDescription = null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("复制电脑最新", fontSize = 12.sp)
                    }
                }

                // 暂停同步快捷栏
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp)
                ) {
                    if (isPaused) {
                        Button(onClick = onResumeSync) { Text("恢复同步", fontSize = 12.sp) }
                    } else {
                        TextButton(onClick = { onPauseSync(5 * 60_000L) }) { Text("暂停5分", fontSize = 12.sp) }
                        TextButton(onClick = { onPauseSync(30 * 60_000L) }) { Text("暂停30分", fontSize = 12.sp) }
                        TextButton(onClick = { onPauseSync(60 * 60_000L) }) { Text("暂停1小时", fontSize = 12.sp) }
                        TextButton(onClick = { onPauseSync(-1L) }) { Text("暂停同步", fontSize = 12.sp) }
                    }
                    TextButton(onClick = { showAdvanced = !showAdvanced }) {
                        Text(if (showAdvanced) "收起隐私与缓存设置" else "隐私、快捷入口与缓存", fontSize = 12.sp)
                    }
                }

                if (!state.clipboardBanner.isNullOrBlank()) {
                    Text(
                        text = state.clipboardBanner,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.primary
                    )
                }

                if (showAdvanced) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(10.dp))
                            .background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.5f))
                            .padding(10.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                            Text("接收电脑 → 手机", modifier = Modifier.weight(1f), fontSize = 13.sp)
                            Switch(
                                checked = state.clipboardSyncPcToPhone,
                                onCheckedChange = { onToggleSyncDirections(it, state.clipboardSyncPhoneToPc) }
                            )
                        }
                        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                            Text("发送手机 → 电脑", modifier = Modifier.weight(1f), fontSize = 13.sp)
                            Switch(
                                checked = state.clipboardSyncPhoneToPc,
                                onCheckedChange = { onToggleSyncDirections(state.clipboardSyncPcToPhone, it) }
                            )
                        }
                        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text("敏感内容自动过滤", fontSize = 13.sp)
                                Text(
                                    "过滤验证码、密码、银行卡号、API Key 与系统敏感标记（无法保证 100% 准确）。",
                                    fontSize = 11.sp,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant
                                )
                            }
                            Switch(checked = state.clipboardSensitiveFilter, onCheckedChange = onToggleSensitiveFilter)
                        }
                        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                            Text("通知栏快捷发送与复制入口", modifier = Modifier.weight(1f), fontSize = 13.sp)
                            Switch(checked = state.clipboardNotifEnabled, onCheckedChange = onToggleQuickNotification)
                        }
                        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text("可选轻悬浮窗（默认关闭）", fontSize = 13.sp)
                                Text("不要求 Root，不使用无障碍权限；点击后进入前台快发剪贴板。", fontSize = 11.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                            Switch(checked = state.clipboardOverlayEnabled, onCheckedChange = onToggleFloatingOverlay)
                        }
                        Text(
                            "本地 SQLite 历史 ${state.clipboardStats.totalCount} 条（收藏 ${state.clipboardStats.favoriteCount} 条） · 图片缓存 ${fmtClipBytes(state.clipboardStats.cacheBytes)}",
                            fontSize = 12.sp,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            OutlinedButton(onClick = onCleanImageCache, modifier = Modifier.weight(1f)) {
                                Text("清非收藏图片缓存", fontSize = 12.sp)
                            }
                            OutlinedButton(onClick = onClearHistoryKeepFav, modifier = Modifier.weight(1f)) {
                                Text("清空历史(留收藏)", fontSize = 12.sp)
                            }
                        }
                    }
                }
            }
        }

        // 搜索与 5 分类筛选
        OutlinedTextField(
            value = state.clipboardSearch,
            onValueChange = onSearchChange,
            label = { Text("搜索剪贴板历史（文字、链接或来源设备）") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth()
        )

        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            ClipboardCategory.entries.forEach { cat ->
                FilterChip(
                    selected = state.clipboardCategory == cat,
                    onClick = { onCategoryChange(cat) },
                    label = { Text(cat.label, fontSize = 12.sp) }
                )
            }
        }

        // 多选批量删除栏
        if (selectedIds.isNotEmpty()) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(8.dp))
                    .background(MaterialTheme.colorScheme.secondaryContainer)
                    .padding(horizontal = 12.dp, vertical = 6.dp)
            ) {
                Text("已选 ${selectedIds.size} 条", modifier = Modifier.weight(1f), fontSize = 13.sp)
                TextButton(onClick = { selectedIds = emptySet() }) { Text("取消") }
                Button(onClick = {
                    onDeleteIds(selectedIds)
                    selectedIds = emptySet()
                }) {
                    Text("批量删除")
                }
            }
        }

        // 历史列表
        if (state.clipboardEntries.isEmpty()) {
            Card(modifier = Modifier.fillMaxWidth()) {
                Text(
                    "暂无剪贴板历史记录。所有历史均仅保存在本机 SQLite 数据库中，不上传第三方服务器。",
                    modifier = Modifier.padding(16.dp),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }
        } else {
            state.clipboardEntries.forEach { item ->
                val checked = item.id in selectedIds
                Card(
                    modifier = Modifier.fillMaxWidth(),
                    colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface)
                ) {
                    Column(
                        modifier = Modifier.padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp)
                    ) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Checkbox(
                                checked = checked,
                                onCheckedChange = { c ->
                                    selectedIds = if (c) selectedIds + item.id else selectedIds - item.id
                                }
                            )
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = "${if (item.pinned) "[置顶] " else ""}${if (item.kind == "image") "图片" else if (item.kind == "link") "链接" else "文字"} · ${item.sourceDevice}",
                                    fontWeight = FontWeight.SemiBold,
                                    fontSize = 13.sp
                                )
                                Text(
                                    text = "${fmtClipTime(item.updatedAt)} · ${fmtClipBytes(item.sizeBytes)}",
                                    fontSize = 11.sp,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant
                                )
                            }
                            IconButton(onClick = { onToggleFavorite(item.id) }) {
                                Icon(
                                    imageVector = if (item.favorite) Icons.Default.Star else Icons.Default.StarBorder,
                                    contentDescription = "收藏",
                                    tint = if (item.favorite) Color(0xFFD97706) else MaterialTheme.colorScheme.onSurfaceVariant
                                )
                            }
                            IconButton(onClick = { onTogglePinned(item.id) }) {
                                Icon(
                                    imageVector = Icons.Default.PushPin,
                                    contentDescription = "置顶",
                                    tint = if (item.pinned) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant
                                )
                            }
                        }

                        if (item.kind == "image" && !item.imagePath.isNullOrBlank()) {
                            val bmp = remember(item.imagePath) {
                                runCatching {
                                    val opts = BitmapFactory.Options().apply { inSampleSize = 2 }
                                    BitmapFactory.decodeFile(item.imagePath, opts)?.asImageBitmap()
                                }.getOrNull()
                            }
                            if (bmp != null) {
                                Image(
                                    bitmap = bmp,
                                    contentDescription = "缩略图",
                                    contentScale = ContentScale.Crop,
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .heightIn(max = 150.dp)
                                        .clip(RoundedCornerShape(8.dp))
                                        .clickable { previewEntry = item }
                                )
                            }
                        } else {
                            Text(
                                text = item.text.orEmpty(),
                                maxLines = 5,
                                overflow = TextOverflow.Ellipsis,
                                fontSize = 13.sp
                            )
                        }

                        Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                            if (item.kind != "image" && !item.text.isNullOrEmpty()) {
                                TextButton(onClick = { onCopyText(item.text) }) {
                                    Icon(Icons.Default.ContentCopy, null, modifier = Modifier.size(15.dp))
                                    Spacer(Modifier.width(4.dp))
                                    Text("复制", fontSize = 12.sp)
                                }
                            }
                            if (item.kind == "image") {
                                TextButton(onClick = { onSaveImage(item) }) {
                                    Icon(Icons.Default.SaveAlt, null, modifier = Modifier.size(15.dp))
                                    Spacer(Modifier.width(4.dp))
                                    Text("存相册", fontSize = 12.sp)
                                }
                            }
                            TextButton(onClick = { onResendEntry(item) }) {
                                Icon(Icons.AutoMirrored.Filled.Send, null, modifier = Modifier.size(15.dp))
                                Spacer(Modifier.width(4.dp))
                                Text("发到电脑", fontSize = 12.sp)
                            }
                            Spacer(Modifier.weight(1f))
                            IconButton(onClick = { onDeleteIds(setOf(item.id)) }) {
                                Icon(Icons.Default.Delete, contentDescription = "删除", modifier = Modifier.size(18.dp))
                            }
                        }
                    }
                }
            }
        }
    }

    // 大图预览弹窗
    val full = previewEntry
    if (full != null && !full.imagePath.isNullOrBlank()) {
        val fullBmp = remember(full.imagePath) {
            runCatching { BitmapFactory.decodeFile(full.imagePath)?.asImageBitmap() }.getOrNull()
        }
        AlertDialog(
            onDismissRequest = { previewEntry = null },
            title = { Text("图片预览 · ${full.sourceDevice}") },
            text = {
                if (fullBmp != null) {
                    Image(
                        bitmap = fullBmp,
                        contentDescription = "大图",
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(max = 360.dp)
                            .clip(RoundedCornerShape(8.dp))
                    )
                } else {
                    Text("无法加载本地图片缓存（文件可能已被清理）")
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    onSaveImage(full)
                    previewEntry = null
                }) { Text("保存到相册") }
            },
            dismissButton = {
                TextButton(onClick = { previewEntry = null }) { Text("关闭") }
            }
        )
    }
}
