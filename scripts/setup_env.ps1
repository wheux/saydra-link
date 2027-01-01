<#
.SYNOPSIS
  一键部署浏览器精听助手本地运行环境（全部安装到 D:\ListeningHelper）。
.DESCRIPTION
  1. 创建 D:\ListeningHelper\.venv 虚拟环境并安装 faster-whisper 等依赖；
  2. 从 GitHub 官方 Releases 下载最新版 yt-dlp.exe 和 deno.exe 到 runtime\bin，并严格校验 SHA-256；
  3. 复用本机已有的 FFmpeg 与 small.en 模型，避免重复下载和占用 C 盘。
#>
param(
    [switch]$ForceRedownloadTools
)

$ErrorActionPreference = 'Stop'
$AppRoot = 'D:\ListeningHelper'
$BinDir = Join-Path $AppRoot 'runtime\bin'
$TmpDir = Join-Path $AppRoot 'data\tmp\setup'
$VenvDir = Join-Path $AppRoot '.venv'

New-Item -ItemType Directory -Path $BinDir, $TmpDir, 'D:\精听材料' -Force | Out-Null

$env:TMP = Join-Path $AppRoot 'data\tmp'
$env:TEMP = Join-Path $AppRoot 'data\tmp'
$env:PIP_CACHE_DIR = Join-Path $TmpDir 'pip-cache'

Write-Host '[1/3] 检查并配置 D 盘 Python 虚拟环境...' -ForegroundColor Cyan
$pyExe = Join-Path $VenvDir 'Scripts\python.exe'
if (-not (Test-Path $pyExe)) {
    python -m venv $VenvDir
}
& $pyExe -m pip install --upgrade pip
& $pyExe -m pip install -r (Join-Path $AppRoot 'requirements.txt')

Write-Host '[2/3] 检查并下载官方 yt-dlp.exe（校验 SHA-256）...' -ForegroundColor Cyan
$ytPath = Join-Path $BinDir 'yt-dlp.exe'
if ($ForceRedownloadTools -or -not (Test-Path $ytPath)) {
    $ytRel = Invoke-RestMethod -Uri 'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest' -Headers @{ 'User-Agent' = 'ListeningHelperSetup' }
    $ytAsset = $ytRel.assets | Where-Object { $_.name -eq 'yt-dlp.exe' } | Select-Object -First 1
    $ytSumAsset = $ytRel.assets | Where-Object { $_.name -eq 'SHA2-256SUMS' } | Select-Object -First 1
    $ytTmp = Join-Path $TmpDir 'yt-dlp.exe'
    $ytSumTmp = Join-Path $TmpDir 'yt-dlp-SHA2-256SUMS.txt'
    Invoke-WebRequest -Uri $ytAsset.browser_download_url -OutFile $ytTmp
    Invoke-WebRequest -Uri $ytSumAsset.browser_download_url -OutFile $ytSumTmp
    $expected = (Get-Content $ytSumTmp | Where-Object { $_ -match '\s+yt-dlp\.exe$' } | Select-Object -First 1).Split()[0].ToLower()
    $actual = (Get-FileHash -Path $ytTmp -Algorithm SHA256).Hash.ToLower()
    if ($actual -ne $expected) {
        throw "yt-dlp.exe SHA-256 校验失败：期望 $expected，实际 $actual"
    }
    Move-Item -Path $ytTmp -Destination $ytPath -Force
    Write-Host "  yt-dlp $($ytRel.tag_name) 校验通过：$actual" -ForegroundColor Green
} else {
    Write-Host "  已存在 yt-dlp：$(& $ytPath --version)" -ForegroundColor Green
}

Write-Host '[3/3] 检查并下载官方 deno.exe（YouTube JS 运行时，校验 SHA-256）...' -ForegroundColor Cyan
$denoPath = Join-Path $BinDir 'deno.exe'
if ($ForceRedownloadTools -or -not (Test-Path $denoPath)) {
    $denoRel = Invoke-RestMethod -Uri 'https://api.github.com/repos/denoland/deno/releases/latest' -Headers @{ 'User-Agent' = 'ListeningHelperSetup' }
    $denoAsset = $denoRel.assets | Where-Object { $_.name -eq 'deno-x86_64-pc-windows-msvc.zip' } | Select-Object -First 1
    $denoSumAsset = $denoRel.assets | Where-Object { $_.name -eq 'deno-x86_64-pc-windows-msvc.zip.sha256sum' } | Select-Object -First 1
    $denoZip = Join-Path $TmpDir 'deno.zip'
    Invoke-WebRequest -Uri $denoAsset.browser_download_url -OutFile $denoZip
    if ($denoSumAsset) {
        $denoSumTmp = Join-Path $TmpDir 'deno.sha256sum'
        Invoke-WebRequest -Uri $denoSumAsset.browser_download_url -OutFile $denoSumTmp
        $m = [regex]::Match((Get-Content $denoSumTmp -Raw), '[0-9a-fA-F]{64}')
        if (-not $m.Success) { throw '无法解析 deno.sha256sum 中的哈希值' }
        $expected = $m.Value.ToLower()
        $actual = (Get-FileHash -Path $denoZip -Algorithm SHA256).Hash.ToLower()
        if ($actual -ne $expected) {
            throw "deno.zip SHA-256 校验失败：期望 $expected，实际 $actual"
        }
        Write-Host "  deno $($denoRel.tag_name) 校验通过：$actual" -ForegroundColor Green
    }
    Expand-Archive -Path $denoZip -DestinationPath $BinDir -Force
} else {
    Write-Host "  已存在 deno：$(& $denoPath --version | Select-Object -First 1)" -ForegroundColor Green
}

Remove-Item -Path $TmpDir -Recurse -Force -ErrorAction SilentlyContinue
Write-Host '环境部署完成，正在执行自检...' -ForegroundColor Cyan
Set-Location $AppRoot
& $pyExe -m host.cli env-check
