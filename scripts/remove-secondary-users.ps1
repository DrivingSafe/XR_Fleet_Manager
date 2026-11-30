<#
.SYNOPSIS
  현재 연결된(USB 및 무선 ADB) 모든 HMD에서 주 계정(Owner, ID=0)을 제외한
  모든 보조 계정(Secondary Users, ID > 0)을 조회하고 일괄 삭제합니다.
#>
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot

function Find-AdbExe {
    $cacheFile = Join-Path $Root "prebuilt\tools\.tools-cache.json"
    if (Test-Path $cacheFile) {
        try {
            $c = Get-Content $cacheFile -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($c.adb -and (Test-Path $c.adb)) { return $c.adb }
        } catch {}
    }
    $candidates = @(
        "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe",
        (Join-Path $Root "prebuilt\tools\platform-tools\adb.exe"),
        (Join-Path $Root "prebuilt\tools\scrcpy\adb.exe")
    )
    foreach ($p in $candidates) {
        if ($p -and (Test-Path $p)) { return $p }
    }
    $cmd = Get-Command adb -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    throw "adb.exe 를 찾을 수 없습니다."
}

$adb = Find-AdbExe
Write-Host ""
Write-Host "==============================================" -ForegroundColor Cyan
Write-Host "  HMD 보조 계정(Secondary User) 일괄 삭제" -ForegroundColor Cyan
Write-Host "==============================================" -ForegroundColor Cyan

$rawDevices = & $adb devices
$targets = @()
$seenHwSerials = @{}

foreach ($line in ($rawDevices -split "\r?\n" | Select-Object -Skip 1)) {
    $trimmed = $line.Trim()
    if (-not $trimmed) { continue }
    $parts = $trimmed -split "\s+"
    if ($parts.Length -ge 2 -and $parts[1] -eq 'device') {
        $id = $parts[0]
        $hwSerial = (& $adb -s $id shell getprop ro.serialno 2>$null | Out-String).Trim()
        if (-not $hwSerial) { $hwSerial = $id }
        if (-not $seenHwSerials.ContainsKey($hwSerial)) {
            $seenHwSerials[$hwSerial] = $true
            $targets += [PSCustomObject]@{ Id = $id; Serial = $hwSerial }
        }
    }
}

if ($targets.Count -eq 0) {
    Write-Host "연결된 HMD가 없습니다. USB 케이블 또는 무선 ADB 연결 상태를 확인해 주세요." -ForegroundColor Yellow
    exit 1
}

foreach ($t in $targets) {
    $dev = $t.Id
    $model = (& $adb -s $dev shell getprop ro.product.model 2>$null | Out-String).Trim()
    Write-Host ""
    Write-Host "▶ 기기 점검: $model ($($t.Serial) / via $dev)" -ForegroundColor Cyan

    $usersOut = (& $adb -s $dev shell pm list users 2>&1) -join "`n"
    $secondary = @()

    foreach ($uLine in ($usersOut -split "\r?\n")) {
        if ($uLine -match 'UserInfo\{(\d+):([^:}]+):') {
            $uid = [int]$Matches[1]
            $uname = $Matches[2]
            if ($uid -eq 0) {
                Write-Host "  - [유지] 주 계정(Owner): ID=0 ($uname)" -ForegroundColor Gray
            } elseif ($uid -gt 0) {
                $secondary += [PSCustomObject]@{ Id = $uid; Name = $uname }
            }
        }
    }

    if ($secondary.Count -eq 0) {
        Write-Host "  ✓ 삭제할 보조 계정이 없습니다 (주 계정만 존재)." -ForegroundColor Green
        continue
    }

    # 현재 활성 계정이 보조 계정이면 먼저 주 계정(0)으로 전환
    $curUserRaw = (& $adb -s $dev shell am get-current-user 2>$null | Out-String).Trim()
    if ($curUserRaw -match '^\d+$' -and [int]$curUserRaw -ne 0) {
        Write-Host "  -> 현재 보조 계정(ID=$curUserRaw) 활성 상태 — 주 계정(ID=0)으로 먼저 전환 중..." -ForegroundColor Yellow
        & $adb -s $dev shell am switch-user 0 | Out-Null
        Start-Sleep -Seconds 2
    }

    foreach ($sec in $secondary) {
        Write-Host "  -> 보조 계정 삭제 중: ID=$($sec.Id) ($($sec.Name))..." -ForegroundColor Yellow
        & $adb -s $dev shell am stop-user -w -f $($sec.Id) 2>$null | Out-Null
        $res = (& $adb -s $dev shell pm remove-user $($sec.Id) 2>&1 | Out-String).Trim()
        if ($res -match 'Success') {
            Write-Host "     ✅ 삭제 완료: ID=$($sec.Id) ($($sec.Name))" -ForegroundColor Green
        } else {
            Write-Host "     ⚠ 삭제 결과 확인 필요 (ID=$($sec.Id)): $res" -ForegroundColor Red
            Write-Host "       (Horizon OS 정책으로 차단된 경우 헤드셋 [설정 → 계정 → 기기 계정]에서 제거 필요)" -ForegroundColor DarkYellow
        }
    }

    Write-Host "  [최종 계정 목록]" -ForegroundColor DarkCyan
    (& $adb -s $dev shell pm list users 2>&1) | ForEach-Object { Write-Host "    $_" -ForegroundColor Gray }
}

Write-Host ""
Write-Host "작업이 완료되었습니다." -ForegroundColor Green
