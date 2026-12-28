@echo off
setlocal
pushd "%~dp0" || exit /b 1
if exist "MP-API-Admin-0.3-win-x64.zip" goto verify
copy /b Admin.part00+Admin.part01+Admin.part02+Admin.part03 "MP-API-Admin-0.3-win-x64.zip" || goto failed
:verify
powershell.exe -NoProfile -Command "if ((Get-FileHash -LiteralPath 'MP-API-Admin-0.3-win-x64.zip' -Algorithm SHA256).Hash -ne '94e9ad84f409a651c7e1f2fc06027d47412e46bde786b57efedc65c6447a5b0f') {exit 1}" || goto failed
echo OK - Extract MP-API-Admin-0.3-win-x64.zip
popd
pause
exit /b 0
:failed
echo Error. Check all four parts and retry in a fresh folder.
popd
pause
exit /b 1
