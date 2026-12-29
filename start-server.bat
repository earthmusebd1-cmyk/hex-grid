@echo off
rem Hex Grid auto-restart launcher: if node exits (crash), wait 5s and start again.
rem Stop with Ctrl+C then answer Y, or just close this window.
cd /d %~dp0
:loop
echo [%date% %time%] starting Hex Grid server...
node server.js
echo [%date% %time%] server exited (code %errorlevel%). Restarting in 5 seconds...
timeout /t 5 /nobreak >nul
goto loop
