@echo off
chcp 65001 >nul
rem  試し実行だけ（Googleには何も送りません）
pushd "%~dp0..\.."
node scripts\clasp\setup-gas.mjs --dry-run %*
popd
pause
