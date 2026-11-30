@echo off
setlocal
set "INSTALL_DIR=%LOCALAPPDATA%\ScanDropClipBridge"
set "STARTUP_VBS=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\ScanDropClipBridge.vbs"
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*ScanDropClipBridge.ps1*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
if exist "%STARTUP_VBS%" del /F /Q "%STARTUP_VBS%"
if exist "%INSTALL_DIR%" rmdir /S /Q "%INSTALL_DIR%"
echo.
echo [OK] ScanDrop background clipboard bridge stopped and uninstalled.
echo.
pause
