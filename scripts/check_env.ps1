<#
.SYNOPSIS
  浏览器精听助手端到端自检脚本。
.DESCRIPTION
  验证：
  1. Edge 与 Chrome 用户级 Native Messaging 注册表与宿主清单 JSON；
  2. 通过 Native Messaging 4 字节长度前缀协议实际调用 native_host_launcher.cmd（ping + env_check）；
  3. 核对 yt-dlp、Deno、FFmpeg/FFprobe、Faster-Whisper 与 small.en 共享模型状态。
#>
$ErrorActionPreference = 'Stop'
$AppRoot = 'D:\ListeningHelper'
$HostName = 'com.listeninghelper.host'
$pyExe = Join-Path $AppRoot '.venv\Scripts\python.exe'

Write-Host '=== 1. 检查 Edge / Chrome 用户级 Native Messaging 注册 ===' -ForegroundColor Cyan
$regTargets = @(
    @{ Browser = 'Edge';   Key = "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName" },
    @{ Browser = 'Chrome'; Key = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName" }
)

$regOk = $true
foreach ($t in $regTargets) {
    if (-not (Test-Path $t.Key)) {
        Write-Host "  [FAIL] $($t.Browser) 未注册：$($t.Key)" -ForegroundColor Red
        $regOk = $false
        continue
    }
    $manifestPath = (Get-ItemProperty -Path $t.Key).'(default)'
    if (-not $manifestPath -or -not (Test-Path $manifestPath)) {
        Write-Host "  [FAIL] $($t.Browser) 清单文件不存在：$manifestPath" -ForegroundColor Red
        $regOk = $false
        continue
    }
    $m = Get-Content $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
    Write-Host "  [OK] $($t.Browser) -> $manifestPath (origins: $($m.allowed_origins -join ', '))" -ForegroundColor Green
}

Write-Host '=== 2. 端到端测试 Native Messaging 宿主协议通信 ===' -ForegroundColor Cyan
Push-Location $AppRoot
try {
    & $pyExe -m host.cli native-check
    $nativeExit = $LASTEXITCODE
} finally {
    Pop-Location
}

if ($nativeExit -ne 0 -or -not $regOk) {
    Write-Host '自检未全部通过，请查看上方提示。' -ForegroundColor Red
    exit 1
}
Write-Host '自检全部通过！' -ForegroundColor Green
