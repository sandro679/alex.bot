@echo off
title Alex Bot - keep this window open (minimize it)
cd /d "%~dp0"

if not exist "src\app.js" goto notextracted

where node >nul 2>nul
if errorlevel 1 goto nonode

echo.
echo   Starting Alex Bot... the app window opens in a few seconds.
echo   Keep this black window open (you can minimize it). Closing it stops the bot.
echo.
node src\app.js %*
if errorlevel 1 pause
exit /b

:nonode
echo.
echo   Alex Bot needs Node.js first. It is free.
echo.
echo   1. The download page is opening now.
echo   2. Download and install the "LTS" version (just click Next, Next, Install).
echo   3. Then double-click "Start Alex Bot" again.
echo.
start "" "https://nodejs.org/en/download"
pause
exit /b

:notextracted
echo.
echo   The zip file is not extracted yet.
echo.
echo   1. Close this window.
echo   2. Right-click alex-bot.zip and choose "Extract All", then click Extract.
echo   3. Open the new alex-bot folder and double-click "Start Alex Bot" there.
echo.
pause
