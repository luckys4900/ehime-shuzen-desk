@echo off
chcp 65001 >nul
rem  【テスト用】名前に【テスト】が付き、本番とは別に保存されます。ビルド → 作成/連携 → push。最初に試し実行を見せ、y で実行。
rem  ダブルクリックで使えます（コマンドの入力は不要）。台帳のURLは、聞かれたら貼り付けます。
pushd "%~dp0..\.."
set "SHEET="
echo 台帳のURLを貼り付けて Enter（台帳がまだ無い最初の回は、何も入れずに Enter）：
set /p SHEET=
echo.
echo ---- 試し実行（何も作りません） ----
if "%SHEET%"=="" (node scripts\clasp\setup-gas.mjs --env test --dry-run) else (node scripts\clasp\setup-gas.mjs --env test --dry-run --sheet-id "%SHEET%")
echo.
set "GO="
set /p GO=この内容でよければ y を入力して Enter（やめるときは何も入れずに Enter）: 
if /i not "%GO%"=="y" (echo 中止しました。 & popd & pause & exit /b 0)
if "%SHEET%"=="" (node scripts\clasp\setup-gas.mjs --env test ) else (node scripts\clasp\setup-gas.mjs --env test --sheet-id "%SHEET%")
popd
pause
