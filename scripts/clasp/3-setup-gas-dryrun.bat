@echo off
chcp 65001 >nul
rem  試し実行だけ（Googleには何も送りません。何も作りません）。本番用。テスト用は先頭に --env test を付ける
pushd "%~dp0..\.."
node scripts\clasp\setup-gas.mjs --dry-run
popd
pause
