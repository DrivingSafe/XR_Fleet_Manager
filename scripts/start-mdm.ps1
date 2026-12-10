<#
.SYNOPSIS
  회사 PC 원클릭 실행기:
  1) Git 원격 저장소가 있으면 최신 코드/APK 자동 pull (업로드 없음)
  2) adb, scrcpy, ffmpeg 설치 여부 확인 및 미설치 시 자동 구성
  3) 의존성 미설치 시 npm install (ffmpeg-static 포함)
  4) 포트 8080 점유 확인 후 control-server + admin-dashboard 실행 (-Background 시 창 없이 logs/ 저장)
#>
param(
    [switch]$Background,
    [switch]$Dev,
    [switch]$Pull,
    [switch]$Setup,
    [switch]$WebXr
)
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$ToolsDir = Join-Path $Root "prebuilt\tools"
$ToolsCacheFile = Join-Path $ToolsDir ".tools-cache.json"
$LogsDir = Join-Path $Root "logs"

function Test-InternetHost($hostname, $timeoutMs = 1200) {
    $tcp = New-Object System.Net.Sockets.TcpClient
    try {
        $iar = $tcp.BeginConnect($hostname, 443, $null, $null)
        if (-not $iar.AsyncWaitHandle.WaitOne($timeoutMs, $false)) { return $false }
        $tcp.EndConnect($iar)
        return $true
    } catch {
        return $false
    } finally {
        $tcp.Close()
    }
}

function Test-LocalHttpOk($url) {
    try {
        $req = [System.Net.HttpWebRequest]::Create($url)
        $req.Proxy = $null
        $req.Method = "GET"
        $req.Timeout = 1000
        $req.ReadWriteTimeout = 1000
        $res = [System.Net.HttpWebResponse]$req.GetResponse()
        $ok = ([int]$res.StatusCode -ge 200 -and [int]$res.StatusCode -lt 400)
        $res.Close()
        return $ok
    } catch {
        return $false
    }
}

function Wait-DashboardReady($timeoutSec = 30) {
    Write-Host -NoNewline "  -> 서버 및 웹 대시보드 부팅 대기 중" -ForegroundColor Yellow
    $deadline = (Get-Date).AddSeconds($timeoutSec)
    while ((Get-Date) -lt $deadline) {
        if ((Test-LocalHttpOk "http://127.0.0.1:3000/api/health") -and (Test-LocalHttpOk "http://127.0.0.1:5173/")) {
            Write-Host " 준비 완료!" -ForegroundColor Green
            return $true
        }
        Write-Host -NoNewline "." -ForegroundColor Yellow
        Start-Sleep -Milliseconds 250
    }
    Write-Host " (시간 초과 — 브라우저를 엽니다)" -ForegroundColor DarkYellow
    return $false
}

function Find-Exe($name, $extraPaths) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    foreach ($p in $extraPaths) {
        if ($p -and (Test-Path $p)) { return $p }
    }
    return $null
}

function Ensure-ScrcpyAndAdb {
    $wasChecked = $false
    $cAdb = $null
    $cScrcpy = $null

    if (-not $Setup -and (Test-Path $ToolsCacheFile)) {
        try {
            $cached = Get-Content $ToolsCacheFile -Raw -Encoding UTF8 | ConvertFrom-Json
            $wasChecked = [bool]$cached.checked
            if ($cached.adb -and (Test-Path $cached.adb)) { $cAdb = $cached.adb }
            if ($cached.scrcpy -and (Test-Path $cached.scrcpy)) { $cScrcpy = $cached.scrcpy }
        } catch {
            # 손상된 캐시 무시 후 재탐색
        }
    }

    $scrcpyDir = Join-Path $ToolsDir "scrcpy"
    $ptDir = Join-Path $ToolsDir "platform-tools"

    $scrcpyPaths = @(
        (Join-Path $scrcpyDir "scrcpy.exe"),
        "C:\scrcpy\scrcpy.exe"
    ) + (Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages\Genymobile.scrcpy*\*\scrcpy.exe" -ErrorAction SilentlyContinue | Select-Object -ExpandProperty FullName)

    $adbPaths = @(
        (Join-Path $ptDir "adb.exe"),
        (Join-Path $scrcpyDir "adb.exe"),
        "C:\platform-tools\adb.exe",
        "C:\scrcpy\adb.exe",
        "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe"
    ) + (Get-ChildItem "C:\Program Files\Unity\Hub\Editor\*\Editor\Data\PlaybackEngines\AndroidPlayer\SDK\platform-tools\adb.exe" -ErrorAction SilentlyContinue | Select-Object -ExpandProperty FullName)

    $adbExe = if ($cAdb) { $cAdb } else { Find-Exe "adb" $adbPaths }
    $scrcpyExe = if ($cScrcpy) { $cScrcpy } else { Find-Exe "scrcpy" $scrcpyPaths }

    if ($adbExe) {
        Write-Host "  -> adb 준비 완료: $adbExe" -ForegroundColor Green
    } elseif ($Setup -or (-not $wasChecked -and (Test-InternetHost "dl.google.com"))) {
        Write-Host "  -> adb 미설치: Android platform-tools 다운로드 시도 중..." -ForegroundColor Yellow
        New-Item -ItemType Directory -Force -Path $ToolsDir | Out-Null
        $ptZip = Join-Path $ToolsDir "platform-tools.zip"
        try {
            Invoke-WebRequest -Uri "https://dl.google.com/android/repository/platform-tools-latest-windows.zip" -OutFile $ptZip -UseBasicParsing -TimeoutSec 20
            Expand-Archive -Path $ptZip -DestinationPath $ToolsDir -Force
            Remove-Item $ptZip -Force -ErrorAction SilentlyContinue
            $adbExe = Join-Path $ptDir "adb.exe"
            Write-Host "  -> adb 자동 구성 완료: $adbExe" -ForegroundColor Green
        } catch {
            Write-Host "  -> adb 다운로드 실패 ($($_.Exception.Message))" -ForegroundColor DarkYellow
        }
    } else {
        Write-Host "  -> adb 미설치 (USB·무선 ADB 제어 불가 — 인터넷 연결 후 -Setup 으로 설치 가능)" -ForegroundColor DarkYellow
    }

    if ($scrcpyExe) {
        Write-Host "  -> scrcpy 준비 완료: $scrcpyExe" -ForegroundColor Green
    } elseif ($Setup) {
        if (Test-InternetHost "api.github.com") {
            Write-Host "  -> scrcpy 다운로드 시도 중 (타임아웃 8초)..." -ForegroundColor Yellow
            New-Item -ItemType Directory -Force -Path $scrcpyDir | Out-Null
            $zipPath = Join-Path $ToolsDir "scrcpy-win64.zip"
            try {
                $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/Genymobile/scrcpy/releases/latest" -Headers @{ "User-Agent" = "QuestMDM" } -TimeoutSec 8
                $asset = $rel.assets | Where-Object { $_.name -match "^scrcpy-win64-.*\.zip$" } | Select-Object -First 1
                if ($asset) {
                    Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $zipPath -UseBasicParsing -TimeoutSec 20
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
                Write-Host "  -> scrcpy 다운로드 실패 (사내망 차단/오프라인 — 웹 관제는 정상 동작)" -ForegroundColor DarkYellow
            }
        } else {
            Write-Host "  -> scrcpy 다운로드 건너뜀 (오프라인 — 웹 관제는 정상 동작)" -ForegroundColor DarkGray
        }
    } else {
        Write-Host "  -> scrcpy 미설치 (선택 도구 — 웹 관제·화면 모니터링은 정상 동작)" -ForegroundColor DarkGray
    }

    try {
        New-Item -ItemType Directory -Force -Path $ToolsDir | Out-Null
        @{ adb = $adbExe; scrcpy = $scrcpyExe; checked = $true } |
            ConvertTo-Json |
            Set-Content -Path $ToolsCacheFile -Encoding UTF8
    } catch {
        # 캐시 기록 실패 시 무시
    }

    return @{ adb = $adbExe; scrcpy = $scrcpyExe }
}

Write-Host ""
Write-Host "==============================================" -ForegroundColor Cyan
Write-Host "  Quest MDM 원격 관제 시스템 시작" -ForegroundColor Cyan
Write-Host "==============================================" -ForegroundColor Cyan

# 1) Git 단방향 pull (-Pull 옵션 지정 시에만 수행)
Write-Host "[1/4] 코드 확인 중..." -ForegroundColor Yellow
if ($Pull -and (Test-Path (Join-Path $Root ".git"))) {
    $git = Get-Command git -ErrorAction SilentlyContinue
    if ($git) {
        $remote = (& git -C $Root remote 2>$null)
        if ($remote) {
            Write-Host "  -> 원격 저장소 최신 변경(git pull) 확인 중..." -ForegroundColor Yellow
            try {
                & git -C $Root pull --ff-only
            } catch {
                Write-Host "  -> git pull 건너뜀 (오프라인 또는 원격 미연결): $($_.Exception.Message)" -ForegroundColor DarkYellow
            }
        }
    }
} else {
    $rev = $null
    if (Test-Path (Join-Path $Root ".git")) {
        $git = Get-Command git -ErrorAction SilentlyContinue
        if ($git) {
            $rev = (& git -C $Root rev-parse --short HEAD 2>$null | Out-String).Trim()
        }
    }
    if ($rev) {
        Write-Host "  -> 로컬 코드 사용 ($rev · 업데이트: git pull 또는 -Pull)" -ForegroundColor DarkGray
    } else {
        Write-Host "  -> 로컬 코드 사용 (업데이트: git pull 또는 -Pull)" -ForegroundColor DarkGray
    }
}

# 2) Node.js 확인 및 PATH 보정 (npm.cmd는 실행되지만 cmd.exe 하위에서 "node"를 못 찾는 환경 방어)
$nodeExe = $null
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ($nodeCmd -and (Test-Path $nodeCmd.Source)) {
    $nodeExe = $nodeCmd.Source
} else {
    $npmCmd = Get-Command npm -ErrorAction SilentlyContinue
    $nodeCandidates = @(
        $(if ($npmCmd) { Join-Path (Split-Path -Parent $npmCmd.Source) "node.exe" }),
        "C:\Program Files\nodejs\node.exe",
        "C:\Program Files (x86)\nodejs\node.exe",
        (Join-Path $env:LOCALAPPDATA "Programs\nodejs\node.exe"),
        $(if ($env:NVM_SYMLINK) { Join-Path $env:NVM_SYMLINK "node.exe" })
    )
    foreach ($c in $nodeCandidates) {
        if ($c -and (Test-Path $c)) { $nodeExe = $c; break }
    }
}
if (-not $nodeExe) {
    throw "Node.js (node.exe) 를 찾을 수 없습니다. https://nodejs.org 에서 LTS 버전을 설치한 뒤 PC(또는 터미널)를 다시 열어주세요."
}
$nodeDir = Split-Path -Parent $nodeExe
$env:PATH = "$nodeDir;$env:PATH"
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
    throw "Node.js (npm) 가 설치되어 있지 않습니다. https://nodejs.org 에서 LTS 버전을 설치해 주세요."
}

foreach ($dir in @("control-server", "admin-dashboard")) {
    $full = Join-Path $Root $dir
    $binCheck = if ($dir -eq "control-server") { "node_modules\.bin\tsc.cmd" } else { "node_modules\.bin\vite.cmd" }
    $needInstall = (-not (Test-Path (Join-Path $full "node_modules"))) -or (-not (Test-Path (Join-Path $full $binCheck)))
    if ($needInstall) {
        Write-Host "  -> $dir 의존성 패키지(npm install) 설치 중..." -ForegroundColor Yellow
        Push-Location $full
        try {
            npm install
            if ($LASTEXITCODE -ne 0) {
                Write-Host "  -> $dir 기본 설치 실패 (사내망/프록시로 인한 postinstall 차단 가능). --ignore-scripts 옵션으로 재시도..." -ForegroundColor DarkYellow
                npm install --ignore-scripts
                if ($LASTEXITCODE -ne 0) {
                    throw "$dir 패키지 설치(npm install)에 실패했습니다. 네트워크/프록시 설정을 확인해 주세요."
                }
            }
        } finally {
            Pop-Location
        }
    }
}

# WebXR 앱 목록 수집 (-WebXr 옵션 지정 시에만 활성화)
$WebXrApps = @()
$WebXrRoot = Join-Path $Root "webxr-apps"
if ($WebXr -and (Test-Path $WebXrRoot)) {
    foreach ($appDir in (Get-ChildItem -Path $WebXrRoot -Directory -ErrorAction SilentlyContinue)) {
        $pkgFile = Join-Path $appDir.FullName "package.json"
        if (-not (Test-Path $pkgFile)) { continue }
        $metaFile = Join-Path $appDir.FullName "webxr.json"
        $meta = $null
        if (Test-Path $metaFile) {
            try { $meta = Get-Content $metaFile -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $meta = $null }
        }
        $appId = if ($meta -and $meta.id) { [string]$meta.id } else { $appDir.Name }
        $appName = if ($meta -and $meta.name) { [string]$meta.name } else { $appDir.Name }
        $httpsPort = if ($meta -and $meta.httpsPort) { [int]$meta.httpsPort } else { 8443 }
        $httpPort = if ($meta -and $meta.httpPort) { [int]$meta.httpPort } else { 8081 }
        $WebXrApps += [pscustomobject]@{
            Id        = $appId
            Name      = $appName
            Dir       = $appDir.FullName
            HttpsPort = $httpsPort
            HttpPort  = $httpPort
        }
    }
}

foreach ($wx in $WebXrApps) {
    $wxModules = Join-Path $wx.Dir "node_modules"
    if (-not (Test-Path $wxModules)) {
        Write-Host "  -> WebXR 앱($($wx.Name)) 패키지 설치 중..." -ForegroundColor Yellow
        Push-Location $wx.Dir
        try {
            npm install
            if ($LASTEXITCODE -ne 0) {
                Write-Host "  -> $($wx.Name) 기본 설치 실패. --ignore-scripts 옵션으로 재시도..." -ForegroundColor DarkYellow
                npm install --ignore-scripts
                if ($LASTEXITCODE -ne 0) {
                    Write-Host "  -> 경고: WebXR 앱($($wx.Name)) npm install 실패 (건너뜀)" -ForegroundColor DarkYellow
                }
            }
        } finally {
            Pop-Location
        }
    }
}

# 2) adb / scrcpy / ffmpeg 실행 도구 확인
Write-Host "[2/4] 실행 도구 확인 중 (필수: adb·ffmpeg / 선택: scrcpy)..." -ForegroundColor Yellow
$tools = Ensure-ScrcpyAndAdb
$ffmpegExe = Find-Exe "ffmpeg" @(
    (Join-Path $Root "prebuilt\ffmpeg.exe"),
    (Join-Path $Root "control-server\node_modules\ffmpeg-static\ffmpeg.exe"),
    "C:\ffmpeg\bin\ffmpeg.exe"
)
if ($ffmpegExe) {
    Write-Host "  -> ffmpeg 준비 완료: $ffmpegExe" -ForegroundColor Green
} else {
    Write-Host "  -> ffmpeg 미확인 (정지 화면 캡처 폴백으로 동작)" -ForegroundColor DarkYellow
}

# 3) 포트 점유 확인 및 빌드
Write-Host "[3/4] 서버 빌드 및 포트 정리 중..." -ForegroundColor Yellow
$portsToCheck = @(8080, 5173)
foreach ($wx in $WebXrApps) {
    if ($wx.HttpsPort -gt 0 -and $portsToCheck -notcontains $wx.HttpsPort) { $portsToCheck += $wx.HttpsPort }
    if ($wx.HttpPort -gt 0 -and $portsToCheck -notcontains $wx.HttpPort) { $portsToCheck += $wx.HttpPort }
}
# 이전 실행의 워치독(powershell) 이 남아 있으면 먼저 종료해야 node 를 죽여도 자동 재시작되어 포트가 충돌하지 않는다
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine -match 'control-server\.crash\.log' -and $_.ProcessId -ne $PID } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

foreach ($checkPort in $portsToCheck) {
    $conn = Get-NetTCPConnection -LocalPort $checkPort -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($conn) {
        $proc = Get-Process -Id $conn.OwningProcess -ErrorAction SilentlyContinue
        if ($proc -and $proc.ProcessName -eq 'node') {
            Write-Host "  -> 기존 node 프로세스(포트 $checkPort, PID $($proc.Id)) 종료 후 재시작..." -ForegroundColor Yellow
            Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
            Start-Sleep -Milliseconds 600
        } elseif ($checkPort -eq 8080) {
            $pname = if ($proc) { "$($proc.ProcessName) (PID $($proc.Id))" } else { "PID $($conn.OwningProcess)" }
            throw "포트 8080이 다른 프로세스($pname)에 의해 점유되어 있습니다. 종료 후 다시 실행해 주세요."
        }
    }
}

function Start-WebXrApps {
    if ($WebXrApps.Count -eq 0) { return }
    New-Item -ItemType Directory -Force -Path $LogsDir | Out-Null
    foreach ($wx in $WebXrApps) {
        if (-not (Test-Path (Join-Path $wx.Dir "node_modules"))) {
            Write-Host "  -> WebXR 앱($($wx.Name)) node_modules 없음 (실행 생략)" -ForegroundColor DarkYellow
            continue
        }
        $wxOut = Join-Path $LogsDir "webxr-$($wx.Id).log"
        $wxErr = Join-Path $LogsDir "webxr-$($wx.Id).err.log"
        $entryJs = Join-Path $wx.Dir "server.js"
        $runCmd = if (Test-Path $entryJs) { "& '$nodeExe' server.js" } else { "npm.cmd start" }
        Start-Process powershell -WindowStyle Hidden -RedirectStandardOutput $wxOut -RedirectStandardError $wxErr -ArgumentList "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "cd '$($wx.Dir)'; `$env:HTTPS_PORT='$($wx.HttpsPort)'; `$env:HTTP_PORT='$($wx.HttpPort)'; $runCmd"
        Write-Host "  -> WebXR 앱 시작: $($wx.Name) (https://localhost:$($wx.HttpsPort), 관리자 http://localhost:$($wx.HttpPort)/admin)" -ForegroundColor Green
    }
}

$wsPort = 8080

$serverDir = Join-Path $Root "control-server"
$dashDir = Join-Path $Root "admin-dashboard"
$adbEnv = if ($tools.adb) { "`$env:ADB_PATH='$($tools.adb)'; " } else { "" }
$scrcpyEnv = if ($tools.scrcpy) { "`$env:SCRCPY_PATH='$($tools.scrcpy)'; " } else { "" }

function Test-NeedBuild($srcDir, $distFile) {
    if (-not (Test-Path $distFile)) { return $true }
    $distTime = (Get-Item $distFile).LastWriteTimeUtc
    $newer = Get-ChildItem -Path $srcDir -Recurse -File -ErrorAction SilentlyContinue |
        Where-Object { $_.LastWriteTimeUtc -gt $distTime } |
        Select-Object -First 1
    return [bool]$newer
}

if (-not $Dev) {
    $serverEntry = Join-Path $serverDir "dist\index.js"
    if (Test-NeedBuild (Join-Path $serverDir "src") $serverEntry) {
        Write-Host "  -> control-server 최신 프로덕션 빌드 생성 중..." -ForegroundColor Yellow
        Push-Location $serverDir
        try {
            npm run build
            if ($LASTEXITCODE -ne 0 -or -not (Test-Path $serverEntry)) {
                throw "control-server 빌드(npm run build)에 실패해 dist\index.js 가 생성되지 않았습니다."
            }
        } finally {
            Pop-Location
        }
    } else {
        Write-Host "  -> control-server 기존 빌드 사용 (변경 없음)" -ForegroundColor DarkGray
    }
    $dashEntry = Join-Path $dashDir "dist\index.html"
    if (Test-NeedBuild (Join-Path $dashDir "src") $dashEntry) {
        Write-Host "  -> admin-dashboard 최신 프로덕션 빌드 생성 중..." -ForegroundColor Yellow
        Push-Location $dashDir
        try {
            npm run build
            if ($LASTEXITCODE -ne 0 -or -not (Test-Path $dashEntry)) {
                throw "admin-dashboard 빌드(npm run build)에 실패해 dist\index.html 이 생성되지 않았습니다."
            }
        } finally {
            Pop-Location
        }
    } else {
        Write-Host "  -> admin-dashboard 기존 빌드 사용 (변경 없음)" -ForegroundColor DarkGray
    }
}

Write-Host "[4/4] 관제 서버 시작 (WS=$wsPort, API=3000, Web=5173)..." -ForegroundColor Yellow
Start-WebXrApps

if ($Dev) {
    if ($Background) {
        New-Item -ItemType Directory -Force -Path $LogsDir | Out-Null
        $serverOut = Join-Path $LogsDir "control-server.log"
        $serverErr = Join-Path $LogsDir "control-server.err.log"
        $dashOut = Join-Path $LogsDir "admin-dashboard.log"
        $dashErr = Join-Path $LogsDir "admin-dashboard.err.log"
        Start-Process powershell -WindowStyle Hidden -RedirectStandardOutput $serverOut -RedirectStandardError $serverErr -ArgumentList "-NoProfile", "-Command", "cd '$serverDir'; ${adbEnv}${scrcpyEnv}`$env:WS_PORT='$wsPort'; `$env:WEB_PORT='0'; npm run dev"
        Start-Process powershell -WindowStyle Hidden -RedirectStandardOutput $dashOut -RedirectStandardError $dashErr -ArgumentList "-NoProfile", "-Command", "cd '$dashDir'; `$env:VITE_WS_PORT='$wsPort'; npm run dev"
        Write-Host "  -> 개발 모드 백그라운드 실행 완료 (로그: $LogsDir)" -ForegroundColor Green
    } else {
        Start-Process powershell -ArgumentList "-NoProfile", "-NoExit", "-Command", "cd '$serverDir'; ${adbEnv}${scrcpyEnv}`$env:WS_PORT='$wsPort'; `$env:WEB_PORT='0'; npm run dev"
        Start-Process powershell -ArgumentList "-NoProfile", "-NoExit", "-Command", "cd '$dashDir'; `$env:VITE_WS_PORT='$wsPort'; npm run dev"
        $null = Wait-DashboardReady 30
        Write-Host "  -> 브라우저 열기: http://localhost:5173/" -ForegroundColor Green
        Start-Process "http://localhost:5173/"
    }
} else {
    # 프로덕션 모드: control-server 단일 프로세스가 API(:3000) + WS(:8080) + 대시보드(:5173)를 통합 서빙
    # 워치독: 어떤 이유로든 node 가 종료되면 종료 코드를 logs\control-server.crash.log 에 남기고 3초 뒤 자동 재시작
    New-Item -ItemType Directory -Force -Path $LogsDir | Out-Null
    $crashLog = Join-Path $LogsDir "control-server.crash.log"
    $serverRun = "while (`$true) { & '$nodeExe' dist/index.js; `$code = `$LASTEXITCODE; Add-Content -Path '$crashLog' -Value ((Get-Date).ToString('s') + ' control-server exited code=' + `$code + ' (auto-restart in 3s)'); Write-Host ('[watchdog] control-server exited (code ' + `$code + '), restarting in 3s...') -ForegroundColor Yellow; Start-Sleep -Seconds 3 }"
    if ($Background) {
        $serverOut = Join-Path $LogsDir "control-server.log"
        $serverErr = Join-Path $LogsDir "control-server.err.log"
        Start-Process powershell -WindowStyle Hidden -RedirectStandardOutput $serverOut -RedirectStandardError $serverErr -ArgumentList "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "cd '$serverDir'; ${adbEnv}${scrcpyEnv}`$env:WS_PORT='$wsPort'; `$env:WEB_PORT='5173'; $serverRun"
        Write-Host "  -> 통합 서버 백그라운드 실행 완료 (로그: $LogsDir)" -ForegroundColor Green
    } else {
        Start-Process powershell -ArgumentList "-NoProfile", "-ExecutionPolicy", "Bypass", "-NoExit", "-Command", "cd '$serverDir'; ${adbEnv}${scrcpyEnv}`$env:WS_PORT='$wsPort'; `$env:WEB_PORT='5173'; $serverRun"
        $null = Wait-DashboardReady 30
        Write-Host "  -> 브라우저 열기: http://localhost:5173/" -ForegroundColor Green
        Start-Process "http://localhost:5173/"
    }
}
