<#
.SYNOPSIS
  회사 PC 배포용 경량 ZIP 패키지를 생성한다 (dist-release/quest-mdm-release.zip).
  - 최신 quest-agent APK 를 prebuilt/ 에 동기화
  - node_modules, Unity Library 등 무거운 임시 폴더 제외
#>
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot

$prebuilt = Join-Path $Root "prebuilt"
New-Item -ItemType Directory -Force -Path $prebuilt | Out-Null

$agentApk = Join-Path $Root "quest-agent\app\build\outputs\apk\debug\app-debug.apk"
if (Test-Path $agentApk) {
    Copy-Item $agentApk (Join-Path $prebuilt "quest-agent-debug.apk") -Force
    Write-Host "Copied prebuilt/quest-agent-debug.apk" -ForegroundColor Green
}

$sdkApk = Join-Path $Root "unity-sdk-test\Builds\sdktest.apk"
if (Test-Path $sdkApk) {
    Copy-Item $sdkApk (Join-Path $prebuilt "sdktest.apk") -Force
    Write-Host "Copied prebuilt/sdktest.apk" -ForegroundColor Green
}

$outDir = Join-Path $Root "dist-release"
$stage = Join-Path $outDir "stage"
$zipPath = Join-Path $outDir "quest-mdm-release.zip"
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
New-Item -ItemType Directory -Force -Path $stage | Out-Null

# 루트 파일 복사
foreach ($f in @("start-mdm.bat", ".gitignore", "README_COMPANY.md", "MANUAL.md", "HANDBACK.md")) {
    $src = Join-Path $Root $f
    if (Test-Path $src) { Copy-Item $src $stage -Force }
}

# 필요한 디렉터리 복사 (node_modules, dist, build, log 제외)
$copyDirs = @("control-server", "admin-dashboard", "unity-sdk", "prebuilt", "scripts", "docs")
foreach ($d in $copyDirs) {
    $srcDir = Join-Path $Root $d
    if (-not (Test-Path $srcDir)) { continue }
    $dstDir = Join-Path $stage $d
    $null = robocopy $srcDir $dstDir /E /XD node_modules dist .git /XF *.log /NFL /NDL /NJH /NJS /nc /ns /np
}

Compress-Archive -Path "$stage\*" -DestinationPath $zipPath -Force
Remove-Item $stage -Recurse -Force

$sizeMb = [Math]::Round((Get-Item $zipPath).Length / 1MB, 2)
Write-Host ""
Write-Host "배포 패키지 생성 완료: $zipPath (${sizeMb} MB)" -ForegroundColor Cyan
