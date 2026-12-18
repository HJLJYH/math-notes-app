@echo off
rem Math Notes: start the computer sync service and open the notes in the browser.
rem Keep the window open while syncing with the phone; closing it stops the service.
chcp 65001 >nul
setlocal
set "NODE=D:\nodejs\node.exe"
if not exist "%NODE%" set "NODE=node"
cd /d "%~dp0"
"%NODE%" server\server.mjs --open
if errorlevel 1 pause
