@echo off
setlocal
cd /d "%~dp0"
set "DW_NODE="
for /f "delims=" %%P in ('where node.exe 2^>nul') do if not defined DW_NODE set "DW_NODE=%%P"
if not defined DW_NODE if exist "%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe" set "DW_NODE=%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe"
if not defined DW_NODE (
  echo Node.js 24 LTS is required. Install it from https://nodejs.org/ and reopen this file.
  pause
  exit /b 1
)
"%DW_NODE%" -e "process.exit(+process.versions.node.split('.')[0]>=24?0:1)"
if errorlevel 1 (
  echo Please install Node.js 24 LTS.
  pause
  exit /b 1
)
set "PORT=4188"
"%DW_NODE%" scripts\demo.mjs --open
if errorlevel 1 pause
