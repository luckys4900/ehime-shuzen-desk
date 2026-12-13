@echo off
chcp 65001 >nul
rem  【テスト用】協力会社を1社追加する（2社目の分離確認用）。
rem  協力会社ごとに③パートナー画面を1つ作ります（1社＝シート1枚＝③1つ＝URL1つ。シートを2社で共有しない）。
pushd "%~dp0..\.."
set "NAME="
echo 協力会社の短い名前を半角の英小文字・数字・ハイフンで入力して Enter（例：b）：
set /p NAME=
if "%NAME%"=="" (echo 中止しました。 & popd & pause & exit /b 0)
echo ---- 試し実行（何も作りません） ----
node scripts\clasp\setup-gas.mjs --env test --partner "%NAME%" --dry-run
set "GO="
set /p GO=この内容でよければ y を入力して Enter: 
if /i not "%GO%"=="y" (echo 中止しました。 & popd & pause & exit /b 0)
node scripts\clasp\setup-gas.mjs --env test --partner "%NAME%"
popd
pause
