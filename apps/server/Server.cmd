@echo off
setlocal
set "NODE_OPTIONS="
set "NODE_PATH="
if not exist "%~dp0runtime\node.exe" (
echo Missing runtime\node.exe. Extract the entire distribution.
exit /b 1
)
set "MP_SERVER_CONFIG=%ProgramData%\MP-API-Server\admin.local.json"
if /I "%~1"=="serve" set "MP_SERVER_CONFIG=%ProgramData%\MP-API-Server\server.json"
if /I "%~1"=="check" set "MP_SERVER_CONFIG=%ProgramData%\MP-API-Server\server.json"
"%~dp0runtime\node.exe" "%~dp0server.cjs" %*
exit /b %errorlevel%
