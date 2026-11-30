@echo off
title ScanDrop Clipboard Bridge (127.0.0.1:18899)
powershell.exe -NoProfile -ExecutionPolicy Bypass -STA -File "%~dp0ScanDropClipBridge.ps1"
pause
