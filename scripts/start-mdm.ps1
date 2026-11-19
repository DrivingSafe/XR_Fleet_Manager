<#
.SYNOPSIS
  회사 PC 원클릭 실행기:
  1) Git 원격 저장소가 있으면 최신 코드/APK 자동 pull (업로드 없음)
  2) adb, scrcpy, ffmpeg 설치 여부 확인 및 미설치 시 자동 구성
  3) 의존성 미설치 시 npm install (ffmpeg-static 포함)
  4) 포트 8080 점유 확인 후 control-server + admin-dashboard 실행 (-Background 시 창 없이 logs/ 저장)
#>
param(
    [switch]$Background
)
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$ToolsDir = Join-Path $Root "prebuilt\tools"
$LogsDir = Join-Path $Root "logs"

function Find-Exe($name, $extraPaths) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    foreach ($p in $extraPaths) {
        if ($p -and (Test-Path $p)) { return $p }
    }
    return $null
}

function Ensure-ScrcpyAndAdb {
    $scrcpyDir = Join-Path $ToolsDir "scrcpy"
    $ptDir = Join-Path $ToolsDir "platform-tools"

    $scrcpyPaths = @(
        (Join-Path $scrcpyDir "scrcpy.exe")
    ) + (Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages\Genymobile.scrcpy*\*\scrcpy.exe" -ErrorAction SilentlyContinue | Select-Object -ExpandProperty FullName)

    $adbPaths = @(
        (Join-Path $ptDir "adb.exe"),
        (Join-Path $scrcpyDir "adb.exe"),
        "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe"
    ) + (Get-ChildItem "C:\Program Files\Unity\Hub\Editor\*\Editor\Data\PlaybackEngines\AndroidPlayer\SDK\platform-tools\adb.exe" -ErrorAction SilentlyContinue | Select-Object -ExpandProperty FullName)

    $scrcpyExe = Find-Exe "scrcpy" $scrcpyPaths
    $adbExe = Find-Exe "adb" $adbPaths

    if (-not $scrcpyExe) {
        Write-Host "  -> scrcpy 미설치: 공식 Windows 버전 자동 다운로드 중..." -ForegroundColor Yellow
        New-Item -ItemType Directory -Force -Path $scrcpyDir | Out-Null
        $zipPath = Join-Path $ToolsDir "scrcpy-win64.zip"
        try {
            $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/Genymobile/scrcpy/releases/latest" -Headers @{ "User-Agent" = "QuestMDM" }
            $asset = $rel.assets | Where-Object { $_.name -match "^scrcpy-win64-.*\.zip$" } | Select-Object -First 1
            if ($asset) {
                Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $zipPath -UseBasicParsing
                $tmpExtract = Join-Path $ToolsDir "scrcpy-tmp"
                if (Test-Path $tmpExtract) { Remove-Item $tmpExtract -Recurse -Force }
                Expand-Archive -Path $zipPath -DestinationPath $tmpExtract -Force
                $inner = Get-ChildItem $tmpExtract -Directory | Select-Object -First 1
                if ($inner) {
                    Copy-Item "$($inner.FullName)\*" $scrcpyDir -Recurse -Force
                }
                Remove-Item $tmpExtract -Recurse -Force -ErrorAction SilentlyContinue
                Remove-Item $zipPath -Force -ErrorAction SilentlyContinue
                $scrcpyExe = Join-Path $scrcpyDir "scrcpy.exe"
                if (-not $adbExe -and (Test-Path (Join-Path $scrcpyDir "adb.exe"))) {
                    $adbExe = Join-Path $scrcpyDir "adb.exe"
                }
                Write-Host "  -> scrcpy 자동 구성 완료: $scrcpyExe" -ForegroundColor Green
            }
        } catch {
            Write-Host "  -> scrcpy 자동 다운로드 실패(네트워크 확인 필요): $($_.Exception.Message)" -ForegroundColor DarkYellow
        }
    } else {
        Write-Host "  -> scrcpy 확인됨: $scrcpyExe" -ForegroundColor Green
    }

    if (-not $adbExe) {
        Write-Host "  -> adb 미설치: Android platform-tools 자동 다운로드 중..." -ForegroundColor Yellow
        New-Item -ItemType Directory -Force -Path $ToolsDir | Out-Null
        $ptZip = Join-Path $ToolsDir "platform-tools.zip"
        try {
            Invoke-WebRequest -Uri "https://dl.google.com/android/repository/platform-tools-latest-windows.zip" -OutFile $ptZip -UseBasicParsing
            Expand-Archive -Path $ptZip -DestinationPath $ToolsDir -Force
            Remove-Item $ptZip -Force -ErrorAction SilentlyContinue
            $adbExe = Join-Path $ptDir "adb.exe"
            Write-Host "  -> adb 자동 구성 완료: $adbExe" -ForegroundColor Green
        } catch {
            Write-Host "  -> adb 자동 다운로드 실패: $($_.Exception.Message)" -ForegroundColor DarkYellow
        }
    } else {
        Write-Host "  -> adb 확인됨: $adbExe" -ForegroundColor Green
    }

    return @{ adb = $adbExe; scrcpy = $scrcpyExe }
}

Write-Host ""
Write-Host "==============================================" -ForegroundColor Cyan
Write-Host "  Quest MDM 원격 관제 시스템 시작" -ForegroundColor Cyan
Write-Host "==============================================" -ForegroundColor Cyan

# 1) Git 단방향 pull (있는 경우)
if (Test-Path (Join-Path $Root ".git")) {
    $git = Get-Command git -ErrorAction SilentlyContinue
    if ($git) {
        $remote = (& git -C $Root remote 2>$null)
        if ($remote) {
            Write-Host "[1/5] 최신 버전 확인 (git pull)..." -ForegroundColor Yellow
            try {
                & git -C $Root pull --ff-only
            } catch {
                Write-Host "  -> git pull 건너뜀 (오프라인 또는 원격 미연결): $($_.Exception.Message)" -ForegroundColor DarkYellow
            }
        }
    }
}

# 2) Node.js 확인 및 npm install (ffmpeg-static 포함)
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
    throw "Node.js (npm) 가 설치되어 있지 않습니다. https://nodejs.org 에서 LTS 버전을 설치해 주세요."
}

foreach ($dir in @("control-server", "admin-dashboard")) {
    $full = Join-Path $Root $dir
    $needInstall = -not (Test-Path (Join-Path $full "node_modules"))
    if ($dir -eq "control-server" -and -not (Test-Path (Join-Path $full "node_modules\ffmpeg-static"))) {
        $needInstall = $true
    }
    if ($needInstall) {
        Write-Host "[2/5] $dir 패키지 설치 중..." -ForegroundColor Yellow
        Push-Location $full
        npm install
        Pop-Location
    }
}

# 3) adb / scrcpy / ffmpeg 자동 확인 및 구성
Write-Host "[3/5] 필수 도구 (adb, scrcpy, ffmpeg) 확인 중..." -ForegroundColor Yellow
$tools = Ensure-ScrcpyAndAdb
$ffmpegOk = (Get-Command ffmpeg -ErrorAction SilentlyContinue) -or (Test-Path (Join-Path $Root "control-server\node_modules\ffmpeg-static\ffmpeg.exe"))
if ($ffmpegOk) {
    Write-Host "  -> ffmpeg 확인됨" -ForegroundColor Green
} else {
    Write-Host "  -> ffmpeg 미확인 (npm install 시 자동 구성됨)" -ForegroundColor DarkYellow
}

# 4) 포트 8080 점유 확인 (Agent 기본 포트가 8080이므로 항상 8080 사용)
$port8080 = Get-NetTCPConnection -LocalPort 8080 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($port8080) {
    $proc = Get-Process -Id $port8080.OwningProcess -ErrorAction SilentlyContinue
    if ($proc -and $proc.ProcessName -eq 'node') {
        Write-Host "  -> 기존 node 서버(PID $($proc.Id)) 종료 후 재시작..." -ForegroundColor Yellow
        Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 1
    } else {
        $pname = if ($proc) { "$($proc.ProcessName) (PID $($proc.Id))" } else { "PID $($port8080.OwningProcess)" }
        throw "포트 8080이 다른 프로세스($pname)에 의해 점유되어 있습니다. 종료 후 다시 실행해 주세요."
    }
}

$wsPort = 8080
Write-Host "[4/5] 서버 실행 (WS_PORT=$wsPort, HTTP=3000, Web=5173)..." -ForegroundColor Yellow

$serverDir = Join-Path $Root "control-server"
$dashDir = Join-Path $Root "admin-dashboard"
$adbEnv = if ($tools.adb) { "`$env:ADB_PATH='$($tools.adb)'; " } else { "" }
$scrcpyEnv = if ($tools.scrcpy) { "`$env:SCRCPY_PATH='$($tools.scrcpy)'; " } else { "" }

if ($Background) {
    New-Item -ItemType Directory -Force -Path $LogsDir | Out-Null
    $serverOut = Join-Path $LogsDir "control-server.log"
    $serverErr = Join-Path $LogsDir "control-server.err.log"
    $dashOut = Join-Path $LogsDir "admin-dashboard.log"
    $dashErr = Join-Path $LogsDir "admin-dashboard.err.log"
    Start-Process powershell -WindowStyle Hidden -RedirectStandardOutput $serverOut -RedirectStandardError $serverErr -ArgumentList "-NoProfile", "-Command", "cd '$serverDir'; ${adbEnv}${scrcpyEnv}`$env:WS_PORT='$wsPort'; npm run dev"
    Start-Process powershell -WindowStyle Hidden -RedirectStandardOutput $dashOut -RedirectStandardError $dashErr -ArgumentList "-NoProfile", "-Command", "cd '$dashDir'; `$env:VITE_WS_PORT='$wsPort'; npm run dev"
    Write-Host "[5/5] 백그라운드 실행 완료 (로그: $LogsDir)" -ForegroundColor Green
} else {
    Start-Process powershell -ArgumentList "-NoExit", "-Command", "cd '$serverDir'; ${adbEnv}${scrcpyEnv}`$env:WS_PORT='$wsPort'; npm run dev"
    Start-Process powershell -ArgumentList "-NoExit", "-Command", "cd '$dashDir'; `$env:VITE_WS_PORT='$wsPort'; npm run dev"

    Start-Sleep -Seconds 3
    Write-Host "[5/5] 브라우저 열기: http://localhost:5173/" -ForegroundColor Green
    Start-Process "http://localhost:5173/"
}
