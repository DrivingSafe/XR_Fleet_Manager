<#
.SYNOPSIS
  Meta Quest 기기 1대를 USB로 연결해 Quest MDM 관제 시스템에 원클릭 등록합니다.
#>
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot

function Find-Adb {
    $cmd = Get-Command adb -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }

    $candidates = @(
        "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe"
    ) + (Get-ChildItem "C:\Program Files\Unity\Hub\Editor\*\Editor\Data\PlaybackEngines\AndroidPlayer\SDK\platform-tools\adb.exe" -ErrorAction SilentlyContinue | Select-Object -ExpandProperty FullName)

    foreach ($p in $candidates) {
        if ($p -and (Test-Path $p)) { return $p }
    }
    throw "adb.exe 를 찾을 수 없습니다. Android SDK platform-tools 또는 Unity Android Build Support 를 설치해 주세요."
}

function Detect-WsPort {
    $listening = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty LocalPort
    if ($listening -contains 8090) { return 8090 }
    if ($listening -contains 8080) { return 8080 }
    return 8080
}

Write-Host ""
Write-Host "==============================================" -ForegroundColor Cyan
Write-Host "  Quest MDM 기기 추가 도우미 (초보자용)" -ForegroundColor Cyan
Write-Host "==============================================" -ForegroundColor Cyan
Write-Host ""

$adb = Find-Adb
$apkCandidates = @(
    (Join-Path $Root "quest-agent\app\build\outputs\apk\debug\app-debug.apk"),
    (Join-Path $Root "prebuilt\quest-agent-debug.apk")
)
$apk = $apkCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $apk) {
    throw "Agent APK 를 찾을 수 없습니다 (quest-agent 빌드 또는 prebuilt\quest-agent-debug.apk 필요)."
}

$wsPort = Detect-WsPort

Write-Host "[1/4] 연결된 Quest 기기 확인 중..." -ForegroundColor Yellow
Write-Host "  - Quest 화면이 켜진 상태에서 USB 케이블을 꽂아 주세요."
Write-Host "  - 헤드셋 안에 'USB 디버깅 허용' 창이 뜨면 [항상 허용] 을 눌러 주세요."
Write-Host ""

$serial = $null
for ($i = 0; $i -lt 30; $i++) {
    $lines = & $adb devices | Select-String "^\S+\s+device$" | Where-Object { $_.Line -notmatch ':' }
    if ($lines) {
        $serial = ($lines[0].Line -split "\s+")[0].Trim()
        break
    }
    Start-Sleep -Seconds 1
}
if (-not $serial) {
    throw "USB로 연결된 Quest 기기를 찾지 못했습니다. 케이블과 헤드셋 내 'USB 디버깅 허용' 여부를 확인 후 다시 실행해 주세요."
}

# 기기 wlan0 대역과 일치하는 PC IP 최우선 → 모바일 핫스팟(192.168.137.x) 우선 → 일반 사설 IP 순 선택
$questWifiOut = (& $adb -s $serial shell ip -4 addr show wlan0 2>$null) -join "`n"
$questIp = if ($questWifiOut -match 'inet\s+(\d+\.\d+\.\d+\.\d+)') { $Matches[1] } else { $null }
$questPrefix = if ($questIp) { ($questIp -split '\.')[0..2] -join '.' } else { $null }

$netAddrs = Get-NetIPAddress -AddressFamily IPv4 |
    Where-Object { $_.IPAddress -notmatch '^127\.|^169\.254\.' -and $_.InterfaceAlias -notmatch 'vEthernet|WSL|Loopback|VMware|VirtualBox' }

$pcIp = $null
if ($questPrefix) {
    $pcIp = $netAddrs | Where-Object { $_.IPAddress.StartsWith("$questPrefix.") } | Select-Object -First 1 -ExpandProperty IPAddress
}
if (-not $pcIp) {
    $pcIp = $netAddrs |
        Where-Object { $_.IPAddress -like '192.168.137.*' -or $_.InterfaceAlias -match '로컬 영역 연결\*|Local Area Connection\*|Wi-Fi Direct|Mobile Hotspot' } |
        Select-Object -First 1 -ExpandProperty IPAddress
}
if (-not $pcIp) {
    $pcIp = $netAddrs | Select-Object -First 1 -ExpandProperty IPAddress
}
if (-not $pcIp) {
    $pcIp = Read-Host "PC 의 Wi-Fi/핫스팟 IP 주소를 입력해 주세요 (예: 192.168.137.1)"
}
$serverUrl = "ws://${pcIp}:${wsPort}"

Write-Host "  -> 기기 인식 완료! 시리얼: $serial" -ForegroundColor Green
Write-Host ""

$defaultAlias = "Quest-$($serial.Substring([Math]::Max(0, $serial.Length - 4)))"
$alias = Read-Host "기기 이름(별칭)을 입력하세요 (예: Quest-02, 그냥 Enter 시 '$defaultAlias')"
if ([string]::IsNullOrWhiteSpace($alias)) { $alias = $defaultAlias }

Write-Host ""
Write-Host "[2/4] Quest Agent 앱 설치 중..." -ForegroundColor Yellow
& $adb -s $serial install -r -g $apk

Write-Host "[3/4] 필수 권한 및 절전 예외 설정 중..." -ForegroundColor Yellow
$pkg = "com.questmdm.agent"
& $adb -s $serial shell appops set $pkg GET_USAGE_STATS allow
& $adb -s $serial shell appops set $pkg SYSTEM_ALERT_WINDOW allow
& $adb -s $serial shell appops set $pkg RUN_ANY_IN_BACKGROUND allow
& $adb -s $serial shell appops set $pkg PROJECT_MEDIA allow
& $adb -s $serial shell appops set $pkg WRITE_SETTINGS allow
& $adb -s $serial shell dumpsys deviceidle whitelist +$pkg | Out-Null
& $adb -s $serial shell setprop debug.oculus.guardian_pause 1 2>$null

Write-Host "[4/4] 관제 서버 주소($serverUrl) 등록 및 무선 ADB 활성화 중..." -ForegroundColor Yellow
$escUrl = [Security.SecurityElement]::Escape($serverUrl)
$escAlias = [Security.SecurityElement]::Escape($alias)
$escSerial = [Security.SecurityElement]::Escape($serial)
$prefsXml = "<?xml version='1.0' encoding='utf-8' standalone='yes' ?><map><string name='serverUrl'>$escUrl</string><string name='alias'>$escAlias</string><string name='serial'>$escSerial</string></map>"
$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($prefsXml))
& $adb -s $serial shell "run-as $pkg sh -c 'mkdir -p shared_prefs && echo $b64 | base64 -d > shared_prefs/questmdm_agent.xml'" 2>$null
& $adb -s $serial shell input keyevent KEYCODE_WAKEUP
& $adb -s $serial shell am broadcast -a com.questmdm.agent.action.PROVISION -n "$pkg/.receiver.BootReceiver" -f 0x00000020 --es serverUrl $serverUrl --es alias $alias --es serial $serial | Out-Null
& $adb -s $serial shell am start -n "$pkg/.MainActivity" --es serverUrl $serverUrl --es alias $alias --es serial $serial | Out-Null
& $adb -s $serial tcpip 5555

Write-Host ""
Write-Host "==============================================" -ForegroundColor Green
Write-Host "  완료! '$alias' ($serial) 등록 성공" -ForegroundColor Green
Write-Host "  서버 주소: $serverUrl" -ForegroundColor Green
Write-Host "  이제 USB 케이블을 뽑으셔도 됩니다." -ForegroundColor Green
Write-Host "  (대시보드 화면에 기기가 표시되는지 확인하세요)" -ForegroundColor Green
Write-Host "==============================================" -ForegroundColor Green
Write-Host ""
