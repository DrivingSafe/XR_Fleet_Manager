<#
.SYNOPSIS
  Windows 로그인 시 XR Fleet 원격 관제 서버를 백그라운드로 자동 실행하도록 작업 스케줄러에 등록합니다.
#>
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$StartScript = Join-Path $Root "scripts\start-mdm.ps1"
$TaskName = "QuestMDM-AutoStart"

$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$StartScript`" -Background"
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Description "XR Fleet 원격 관제 서버 자동 시작" -Force | Out-Null

Write-Host "자동 시작 작업 등록 완료: $TaskName" -ForegroundColor Green
Write-Host "  - 실행 스크립트: $StartScript -Background"
Write-Host "  - 해제 방법: scripts\uninstall-autostart.ps1 실행"
