@echo off
title Alex Bot - measuring disk saves
cd /d "%~dp0\..\.."

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found. Install it from https://nodejs.org first.
  pause
  exit /b 1
)

echo.
echo   Measuring how long Alex Bot's saves take on this PC (about one minute).
echo   It only writes test data to a temporary folder and deletes it afterwards.
echo.
node tools\perf\save-cost.mjs
echo.
echo   Copy the lines above (or send the file tools\perf\save-cost-results.txt).
pause
