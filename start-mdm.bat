@echo off
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-mdm.ps1" %*
if errorlevel 1 (
  echo.
  echo [ERROR] Failed to start XR Fleet Manager. Check the message above.
  pause
  exit /b 1
)
