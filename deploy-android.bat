@echo off
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0mobile\deploy-android.ps1" %*
set EXITCODE=%ERRORLEVEL%
if not "%EXITCODE%"=="0" (
  echo.
  echo Deployment failed with error code %EXITCODE%.
)
echo.
pause
exit /b %EXITCODE%
