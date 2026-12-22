@echo off
setlocal
title Trading 212 Web Dashboard
cd /d "%~dp0"
if errorlevel 1 (
  echo ERROR: Could not open the project folder.
  pause
  exit /b 1
)

echo Starting the web dashboard...
echo Keep this window open while using the dashboard.
echo Open the Local address shown below in your browser.
echo.
call npm run dev --workspace @t212/web
set "result=%errorlevel%"
echo.
if not "%result%"=="0" (
  echo ERROR: The dashboard exited with code %result%.
) else (
  echo The dashboard has stopped.
)
pause
exit /b %result%
