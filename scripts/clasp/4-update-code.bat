@echo off
chcp 65001 >nul
rem  コードを直したあと、作成済みの3つへ push だけ行う（新しいプロジェクトは作りません）。
rem  push のあと、デプロイの「管理 → 編集 → 新バージョン」は画面で手作業（docs/BACKUP_RESTORE.md 参照）。
pushd "%~dp0..\.."
node scripts\clasp\setup-gas.mjs --push-only
popd
pause
