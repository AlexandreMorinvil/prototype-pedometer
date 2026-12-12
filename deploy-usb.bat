@echo off
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0mobile\deploy-android.ps1" -UsbOnly %*
set EXITCODE=%ERRORLEVEL%
if not "%EXITCODE%"=="0" (
  echo.
  echo USB deployment failed with error code %EXITCODE%.
)
echo.
pause
exit /b %EXITCODE%
