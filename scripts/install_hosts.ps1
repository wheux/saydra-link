<#
.SYNOPSIS
  为 Microsoft Edge 和 Google Chrome 注册用户级 Native Messaging 本地宿主。
.DESCRIPTION
  默认写入 extension\manifest.json 固定公钥对应的扩展 ID（Edge 与 Chrome 相同），
  同时也支持通过参数传入或追加两款浏览器中实际生成的扩展 ID。
#>
param(
    [string]$EdgeExtensionId = 'ngdeoiaadfkfbfibmjepcamginiocagi',
    [string]$ChromeExtensionId = 'ngdeoiaadfkfbfibmjepcamginiocagi',
    [string[]]$ExtraExtensionIds = @()
)

$ErrorActionPreference = 'Stop'
$AppRoot = 'D:\ListeningHelper'
$HostName = 'com.listeninghelper.host'
$LauncherPath = Join-Path $AppRoot 'scripts\native_host_launcher.cmd'
$ManifestDir = Join-Path $AppRoot 'runtime\manifests'

if (-not (Test-Path $LauncherPath)) {
    throw "未找到宿主启动器：$LauncherPath"
}
New-Item -ItemType Directory -Path $ManifestDir -Force | Out-Null

function Test-ExtensionId([string]$Id) {
    if ($Id -notmatch '^[a-p]{32}$') {
        throw "扩展 ID 格式无效：$Id（应为 32 位小写字母 a-p）"
    }
}

Test-ExtensionId $EdgeExtensionId
Test-ExtensionId $ChromeExtensionId
foreach ($eid in $ExtraExtensionIds) {
    if ($eid) { Test-ExtensionId $eid }
}

$edgeOrigins = @("chrome-extension://$EdgeExtensionId/")
$chromeOrigins = @("chrome-extension://$ChromeExtensionId/")
foreach ($eid in $ExtraExtensionIds) {
    if ($eid) {
        $origin = "chrome-extension://$eid/"
        if ($edgeOrigins -notcontains $origin) { $edgeOrigins += $origin }
        if ($chromeOrigins -notcontains $origin) { $chromeOrigins += $origin }
    }
}

function Write-HostManifest([string]$TargetPath, [string[]]$Origins) {
    $obj = [ordered]@{
        name            = $HostName
        description     = 'Browser Listening Helper Native Host for Saydra'
        path            = $LauncherPath
        type            = 'stdio'
        allowed_origins = $Origins
    }
    $json = $obj | ConvertTo-Json -Depth 4
    # 使用 UTF-8 无 BOM 写入，确保 Chrome / Edge 严格兼容
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($TargetPath, $json + "`n", $utf8NoBom)
}

$edgeManifestPath = Join-Path $ManifestDir 'com.listeninghelper.host.edge.json'
$chromeManifestPath = Join-Path $ManifestDir 'com.listeninghelper.host.chrome.json'

Write-HostManifest -TargetPath $edgeManifestPath -Origins $edgeOrigins
Write-HostManifest -TargetPath $chromeManifestPath -Origins $chromeOrigins

# 分别写入 Edge 和 Chrome 用户级注册表（HKCU，无需管理员权限）
$edgeRegKey = "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName"
$chromeRegKey = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName"

New-Item -Path $edgeRegKey -Force | Out-Null
Set-ItemProperty -Path $edgeRegKey -Name '(Default)' -Value $edgeManifestPath

New-Item -Path $chromeRegKey -Force | Out-Null
Set-ItemProperty -Path $chromeRegKey -Name '(Default)' -Value $chromeManifestPath

Write-Host 'Native Messaging 宿主注册成功：' -ForegroundColor Green
Write-Host "  Edge   注册表: $edgeRegKey -> $edgeManifestPath"
Write-Host "  Edge   允许 ID: $($edgeOrigins -join ', ')"
Write-Host "  Chrome 注册表: $chromeRegKey -> $chromeManifestPath"
Write-Host "  Chrome 允许 ID: $($chromeOrigins -join ', ')"
