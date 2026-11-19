<#
.SYNOPSIS
  등록된 XR Fleet 자동 시작 작업(QuestMDM-AutoStart)을 제거합니다.
#>
$ErrorActionPreference = 'Stop'
$TaskName = "QuestMDM-AutoStart"

if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "자동 시작 작업 제거 완료: $TaskName" -ForegroundColor Green
} else {
    Write-Host "등록된 자동 시작 작업이 없습니다: $TaskName" -ForegroundColor Yellow
}
