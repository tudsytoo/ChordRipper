@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0"
where node.exe >nul 2>nul
if errorlevel 1 (
  echo ChordRipper requires Node.js 22 or newer. Get it at https://nodejs.org/
  pause
  exit /b 1
)
node -e "if (!(Number(process.versions.node.split('.')[0]) >= 22)) process.exit(1)"
if errorlevel 1 (
  echo Install Node.js 22 or newer from https://nodejs.org/ and try again.
  pause
  exit /b 1
)
node "%~dp0launch.mjs" --open
if errorlevel 1 pause
