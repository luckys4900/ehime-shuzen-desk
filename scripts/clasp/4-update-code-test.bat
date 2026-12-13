@echo off
chcp 65001 >nul
rem  【テスト用】コードを直したあと、テスト用の作成済みプロジェクトへ push だけ行う。
rem  push のあと、デプロイの「管理 → 鉛筆 → バージョン：新バージョン → デプロイ」は画面で手作業（docs\BACKUP_RESTORE.md 4-1 の逆の操作）。
pushd "%~dp0..\.."
node scripts\clasp\setup-gas.mjs --env test --push-only
popd
pause
