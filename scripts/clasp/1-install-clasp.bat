@echo off
chcp 65001 >nul
rem  clasp（Google公式のApps Script用ツール）を入れる。最初に1回だけ
node --version >nul 2>&1 || (echo [NG] Node.js が入っていません。https://nodejs.org/ から LTS を入れてください。& pause & exit /b 1)
echo clasp をインストールします（Node.js 22以上が必要です。下に出るバージョンを確認）
node --version
call npm install -g @google/clasp
if errorlevel 1 (echo [NG] インストールに失敗しました。 & pause & exit /b 1)
call clasp --version
echo.
echo [OK] 次は 2-login.bat です。その前に https://script.google.com/home/usersettings で「Google Apps Script API」をオンにしてください。
pause
