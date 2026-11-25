@echo off
title Alex Bot - test run (practice and fakes only)
cd /d "%~dp0\..\.."

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found. Install it from https://nodejs.org first.
  pause
  exit /b 1
)

echo.
echo   Running Alex Bot's tests on this PC (about 5 to 10 minutes).
echo   Practice mode and fake services only. Nothing leaves this computer.
echo.
node tools\windows\run-tests.mjs
echo.
echo   Copy the lines above (or send the file tools\windows\test-results.txt).
pause
