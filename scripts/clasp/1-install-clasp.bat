@echo off
chcp 65001 >nul
rem  clasp（Google公式のApps Script用ツール）を、動作確認した版（3.4.1）で入れる。最初に1回だけ。
rem  版を変えるときは、必ず scripts\clasp\setup-gas.mjs と docs を確認してから。
node --version >nul 2>&1 || (echo [NG] Node.js が入っていません。https://nodejs.org/ から LTS を入れてください。& pause & exit /b 1)
echo Node.js のバージョン（22以上が必要です）：
node --version
call npm install -g @google/clasp@3.4.1
if errorlevel 1 (echo [NG] インストールに失敗しました。 & pause & exit /b 1)
call clasp --version
echo.
echo [OK] 次は 2-login.bat です。その前に https://script.google.com/home/usersettings で「Google Apps Script API」をオンにしてください。
pause
