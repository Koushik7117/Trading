@echo off
setlocal
title Trading 212 Bot Control
cd /d "%~dp0"
if errorlevel 1 (
  echo ERROR: Could not open the project folder.
  pause
  exit /b 1
)

echo Starting the bot control service...
echo Keep this window open while using the dashboard.
echo The service builds the required packages before starting.
echo.
call npm run control
set "result=%errorlevel%"
echo.
if not "%result%"=="0" (
  echo ERROR: The control service exited with code %result%.
) else (
  echo The control service has stopped.
)
pause
exit /b %result%
