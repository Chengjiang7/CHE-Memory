@echo off
where node >nul 2>nul
if errorlevel 1 (
  >&2 echo Install Node.js 22 or newer and add it to PATH.
  exit /b 1
)
node "%~dp0packages\memory-standalone\bin\che-memory.mjs" %*
exit /b %ERRORLEVEL%
