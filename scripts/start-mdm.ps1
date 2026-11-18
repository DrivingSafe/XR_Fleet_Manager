<#
.SYNOPSIS
  회사 PC 원클릭 실행기:
  1) Git 원격 저장소가 있으면 최신 코드/APK 자동 pull (업로드 없음)
  2) 의존성 미설치 시 npm install
  3) 포트 충돌 확인 후 control-server + admin-dashboard 실행 및 브라우저 오픈
#>
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot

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
            Write-Host "[1/4] 최신 버전 확인 (git pull)..." -ForegroundColor Yellow
            try {
                & git -C $Root pull --ff-only
            } catch {
                Write-Host "  -> git pull 건너뜀 (오프라인 또는 원격 미연결): $($_.Exception.Message)" -ForegroundColor DarkYellow
            }
        }
    }
}

# 2) Node.js 확인 및 npm install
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
        Write-Host "[2/4] $dir 패키지 설치 중..." -ForegroundColor Yellow
        Push-Location $full
        npm install
        Pop-Location
    }
}

# 3) 포트 8080 충돌 여부 확인 (점유 중이면 8090 사용)
$listening = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty LocalPort
$wsPort = if ($listening -contains 8080) { 8090 } else { 8080 }
Write-Host "[3/4] 서버 실행 (WS_PORT=$wsPort, HTTP=3000, Web=5173)..." -ForegroundColor Yellow

$serverDir = Join-Path $Root "control-server"
$dashDir = Join-Path $Root "admin-dashboard"

Start-Process powershell -ArgumentList "-NoExit", "-Command", "cd '$serverDir'; `$env:WS_PORT='$wsPort'; npm run dev"
Start-Process powershell -ArgumentList "-NoExit", "-Command", "cd '$dashDir'; `$env:VITE_WS_PORT='$wsPort'; npm run dev"

Start-Sleep -Seconds 3
Write-Host "[4/4] 브라우저 열기: http://localhost:5173/" -ForegroundColor Green
Start-Process "http://localhost:5173/"
