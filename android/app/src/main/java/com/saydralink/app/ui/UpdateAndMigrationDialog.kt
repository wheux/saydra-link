package com.saydralink.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.saydralink.app.BuildConfig
import com.saydralink.app.data.AppUpdateState

@Composable
fun UpdateAndMigrationDialog(
    updateState: AppUpdateState,
    migrationBanner: String?,
    onDismiss: () -> Unit,
    onCheckUpdate: () -> Unit,
    onDownloadUpdate: () -> Unit,
    onInstallDownloaded: () -> Unit,
    onExportMigration: (passphrase: String) -> Unit,
    onImportMigration: (passphrase: String) -> Unit
) {
    var passphrase by remember { mutableStateOf("") }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("应用更新与数据迁移", fontWeight = FontWeight.SemiBold, fontSize = 17.sp) },
        text = {
            Column(
                modifier = Modifier.fillMaxWidth().verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                Text(
                    "当前版本：v${BuildConfig.VERSION_NAME}（versionCode ${BuildConfig.VERSION_CODE}）",
                    fontSize = 13.sp,
                    fontWeight = FontWeight.Medium
                )
                Text(
                    "发布源：https://github.com/wheux/saydra-link/releases",
                    fontSize = 11.sp,
                    color = Color(0xFF6B7280)
                )

                when (updateState) {
                    AppUpdateState.Idle -> {
                        OutlinedButton(onClick = onCheckUpdate, modifier = Modifier.fillMaxWidth()) {
                            Text("检查新版本")
                        }
                    }
                    AppUpdateState.Checking -> {
                        Text("正在检查 Saydra Link 新版本…", fontSize = 13.sp, color = Color(0xFF2563EB))
                        LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                    }
                    is AppUpdateState.Latest -> {
                        Text("已是最新版本（v${updateState.currentVersion}）", fontSize = 13.sp, color = Color(0xFF15803D))
                        OutlinedButton(onClick = onCheckUpdate, modifier = Modifier.fillMaxWidth()) {
                            Text("重新检查")
                        }
                    }
                    is AppUpdateState.Available -> {
                        Surface(color = Color(0xFFEFF6FF), shape = RoundedCornerShape(10.dp), modifier = Modifier.fillMaxWidth()) {
                            Column(modifier = Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Text(
                                    "发现新版本 v${updateState.release.versionName}",
                                    fontWeight = FontWeight.SemiBold,
                                    color = Color(0xFF1D4ED8)
                                )
                                updateState.release.releaseNotes.take(4).forEach { line ->
                                    Text("• $line", fontSize = 12.sp, color = Color(0xFF374151))
                                }
                            }
                        }
                        Button(onClick = onDownloadUpdate, modifier = Modifier.fillMaxWidth()) {
                            Text("应用内下载更新（保留配对与草稿）")
                        }
                    }
                    is AppUpdateState.Downloading -> {
                        Text(
                            "正在下载 v${updateState.release.versionName}（${updateState.percent}%）…",
                            fontSize = 13.sp,
                            color = Color(0xFF2563EB)
                        )
                        LinearProgressIndicator(
                            progress = { (updateState.percent / 100f).coerceIn(0.02f, 1f) },
                            modifier = Modifier.fillMaxWidth()
                        )
                    }
                    is AppUpdateState.ReadyToInstall -> {
                        Text(
                            text = if (updateState.deferredReason != null) {
                                "v${updateState.release.versionName} 已下载完成 · ${updateState.deferredReason}"
                            } else {
                                "v${updateState.release.versionName} 已下载并通过校验，可交给系统确认安装"
                            },
                            fontSize = 13.sp,
                            color = if (updateState.deferredReason != null) Color(0xFFD97706) else Color(0xFF15803D)
                        )
                        Button(onClick = onInstallDownloaded, modifier = Modifier.fillMaxWidth()) {
                            Text(if (updateState.deferredReason != null) "等待空闲后自动安装 / 再次尝试" else "安装更新")
                        }
                    }
                    is AppUpdateState.Error -> {
                        Text(updateState.message, fontSize = 12.sp, color = Color(0xFFDC2626))
                        OutlinedButton(onClick = onCheckUpdate, modifier = Modifier.fillMaxWidth()) {
                            Text("重试检查")
                        }
                    }
                }

                HorizontalDivider(modifier = Modifier.padding(vertical = 4.dp))

                Text("加密数据迁移（换正式签名 / 换机免重新扫码）", fontWeight = FontWeight.SemiBold, fontSize = 13.sp)
                Text(
                    "同签名版本升级会自动保留所有数据。若未来切换正式签名需要卸载重装，可先用临时口令导出加密迁移包（AES-256-GCM），装完新版后导入即可免扫码恢复。",
                    fontSize = 11.sp,
                    color = Color(0xFF6B7280)
                )
                OutlinedTextField(
                    value = passphrase,
                    onValueChange = { passphrase = it },
                    label = { Text("迁移口令（至少 4 位）") },
                    singleLine = true,
                    visualTransformation = PasswordVisualTransformation(),
                    modifier = Modifier.fillMaxWidth()
                )
                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(
                        onClick = { onExportMigration(passphrase) },
                        enabled = passphrase.trim().length >= 4,
                        modifier = Modifier.weight(1f)
                    ) {
                        Text("导出迁移包", fontSize = 12.sp)
                    }
                    Button(
                        onClick = { onImportMigration(passphrase) },
                        enabled = passphrase.trim().length >= 4,
                        modifier = Modifier.weight(1f)
                    ) {
                        Text("导入恢复", fontSize = 12.sp)
                    }
                }

                if (!migrationBanner.isNullOrBlank()) {
                    Spacer(Modifier.height(2.dp))
                    Text(migrationBanner, fontSize = 12.sp, color = Color(0xFF1D4ED8))
                }
            }
        },
        confirmButton = {
            TextButton(onClick = onDismiss) { Text("关闭") }
        }
    )
}
