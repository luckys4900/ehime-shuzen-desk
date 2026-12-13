@echo off
chcp 65001 >nul
rem  Googleの公式ログイン。ブラウザが開くので、運営用のGoogleアカウントで許可する。
rem  ログイン情報は clasp が自分のPC内で管理します。このリポジトリのスクリプトは読みも写しもしません。
echo ブラウザが開きます。運営用のGoogleアカウントでログインし、許可してください。
call clasp login
if errorlevel 1 (echo [NG] ログインに失敗しました。 & pause & exit /b 1)
echo.
echo [OK] 次は 3-setup-gas.bat です。
pause
