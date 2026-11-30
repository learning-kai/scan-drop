@echo off
setlocal
set "INSTALL_DIR=%LOCALAPPDATA%\ScanDropClipBridge"
set "STARTUP_VBS=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\ScanDropClipBridge.vbs"
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*ScanDropClipBridge.ps1*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
if not exist "%INSTALL_DIR%" mkdir "%INSTALL_DIR%"
copy /Y "%~dp0ScanDropClipBridge.ps1" "%INSTALL_DIR%\ScanDropClipBridge.ps1" >nul
if exist "%~dp0allowed-origins.txt" copy /Y "%~dp0allowed-origins.txt" "%INSTALL_DIR%\allowed-origins.txt" >nul
(
  echo Set shell = CreateObject^("WScript.Shell"^)
  echo cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -STA -File ""%INSTALL_DIR%\ScanDropClipBridge.ps1"""
  echo shell.Run cmd, 0, False
) > "%STARTUP_VBS%"
wscript.exe "%STARTUP_VBS%"
echo.
echo [OK] ScanDrop background clipboard bridge installed and started silently!
echo [OK] It will auto-start silently every time Windows logs in.
echo [INFO] Install dir: %INSTALL_DIR%
echo.
pause
