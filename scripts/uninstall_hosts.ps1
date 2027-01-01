<#
.SYNOPSIS
  卸载浏览器精听助手的 Edge / Chrome Native Messaging 宿主注册。
.DESCRIPTION
  默认仅移除两款浏览器的用户级注册表项和宿主清单 JSON；
  严格保留 D:\精听材料 中已下载的所有音视频/字幕材料，以及 D:\pyVideoTrans 中的共享模型与 FFmpeg。
  如传入 -RemoveRuntime，将一并清理 D:\ListeningHelper\.venv、runtime 和 data 目录。
#>
param(
    [switch]$RemoveRuntime
)

$ErrorActionPreference = 'Stop'
$AppRoot = 'D:\ListeningHelper'
$HostName = 'com.listeninghelper.host'

$regKeys = @(
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName"
)

foreach ($key in $regKeys) {
    if (Test-Path $key) {
        Remove-Item -Path $key -Recurse -Force
        Write-Host "已移除注册表项：$key" -ForegroundColor Green
    } else {
        Write-Host "注册表项不存在（跳过）：$key" -ForegroundColor DarkGray
    }
}

$manifestDir = Join-Path $AppRoot 'runtime\manifests'
if (Test-Path $manifestDir) {
    Remove-Item -Path $manifestDir -Recurse -Force
    Write-Host "已清理宿主清单目录：$manifestDir" -ForegroundColor Green
}

if ($RemoveRuntime) {
    foreach ($sub in @('.venv', 'runtime', 'data')) {
        $p = Join-Path $AppRoot $sub
        if (Test-Path $p) {
            Remove-Item -Path $p -Recurse -Force
            Write-Host "已清理运行环境目录：$p" -ForegroundColor Yellow
        }
    }
}

Write-Host ''
Write-Host '卸载完成。以下内容已安全保留，未被删除：' -ForegroundColor Cyan
Write-Host '  1. 已下载的精听材料：D:\精听材料（以及您自定义的其他保存目录）'
Write-Host '  2. 共享模型与 FFmpeg：D:\pyVideoTrans'
Write-Host '提示：如需彻底停用浏览器扩展，请在 Edge（edge://extensions）和 Chrome（chrome://extensions）中手动移除“浏览器精听助手”。'
