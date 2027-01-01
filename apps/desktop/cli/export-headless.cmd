@echo off
setlocal DisableDelayedExpansion
set "ELECTRON_RUN_AS_NODE=1"
"%~dp0..\..\..\..\DHSU.exe" --expose-internals "%~dp0..\..\..\runtime\cli\export-headless.js" %*
exit /b %errorlevel%
