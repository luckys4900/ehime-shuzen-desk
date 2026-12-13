@echo off
chcp 65001 >nul
rem  ビルド → 作成/連携 → push。最初に「試し実行」します（何も作りません）。
rem  台帳をまだ作っていない最初の回は、そのまま実行（②は後回しになります）。
rem  2回目（台帳ができたあと）は、台帳のURLかIDを付けて実行：3-setup-gas.bat 台帳のURL
pushd "%~dp0..\.."
echo ---- 試し実行（何も作りません） ----
if "%~1"=="" (node scripts\clasp\setup-gas.mjs --dry-run) else (node scripts\clasp\setup-gas.mjs --dry-run --sheet-id "%~1")
echo.
set /p GO=この内容でよければ y を入力して Enter（やめるときは何も入れずに Enter）: 
if /i not "%GO%"=="y" (echo 中止しました。 & popd & pause & exit /b 0)
if "%~1"=="" (node scripts\clasp\setup-gas.mjs) else (node scripts\clasp\setup-gas.mjs --sheet-id "%~1")
popd
pause
