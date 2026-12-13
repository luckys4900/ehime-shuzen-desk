@echo off
chcp 65001 >nul
rem  【本番用】コードを直したあと、作成済みのプロジェクト（追加の協力会社分を含む）へ push だけ行う。新しいプロジェクトは作りません。
rem  push のあと、デプロイの「管理 → 鉛筆 → バージョン：新バージョン → デプロイ」は画面で手作業（docs\BACKUP_RESTORE.md 4-1 の逆の操作）。
pushd "%~dp0..\.."
node scripts\clasp\setup-gas.mjs --push-only
popd
pause
