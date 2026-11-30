@echo off
chcp 65001 >nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-mdm.ps1" %*
if errorlevel 1 (
  echo.
  echo [오류] 실행 중 문제가 발생했습니다. 위 오류 메시지를 확인해 주세요.
  pause
  exit /b 1
)
