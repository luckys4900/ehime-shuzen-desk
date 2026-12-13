@echo off
rem ============================================================
rem  ワンクリック確認：ログイン方式・環境変数・設定・鎖・追加使用量の確認ファイル
rem  （依頼は取得しません。claude で文面は処理しません）
rem ============================================================
chcp 65001 >nul
setlocal EnableExtensions
set "ENVBAT=%USERPROFILE%\ehime-lead\env.bat"
set "LEAD_DATA_DIR=%USERPROFILE%\ehime-lead\data"
if exist "%ENVBAT%" call "%ENVBAT%"
if not exist "%ENVBAT%" echo [NG] %ENVBAT% がありません（手順3）。
echo.
echo ---- 環境変数の確認（従量課金につながるものが「設定あり」だとNG） ----
for %%V in (ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL CLAUDE_CODE_USE_BEDROCK CLAUDE_CODE_USE_VERTEX CLAUDE_CODE_USE_FOUNDRY AWS_BEARER_TOKEN_BEDROCK CLAUDE_CODE_OAUTH_TOKEN) do call :chk %%V
echo.
set "PY=python"
where python >nul 2>&1 || set "PY=py -3"
pushd "%~dp0..\..\lead-engine" || exit /b 2
set "PYTHONPATH=%CD%"
set PYTHONUTF8=1
echo ---- 事前チェック（ログイン方式・設定ファイル・鎖・確認ファイル）----
%PY% -m lead_engine queue preflight
set RC=%ERRORLEVEL%
popd
echo.
if "%RC%"=="0" (echo [OK] 実行できます。) else (echo [NG] コード %RC% ： 78=サブスクと確認できない／設定が課金経路になりうる／確認ファイルが無い・古い,  2=設定不足)
echo.
echo ---- 毎月の確認（コードからは読めません）----
echo  1. https://claude.ai の Settings ^> Usage を開き、「追加使用量（usage credits / extra usage）」がOFFか確認
echo  2. OFFだったら、今日の日付だけを書いたファイルを作る（確認の有効期間は31日）：
echo       %USERPROFILE%\ehime-lead\usage-credits-off.txt     例）2026-12-13
echo.
pause
endlocal & exit /b %RC%

:chk
if defined %1 (echo   [NG] %1 が設定されています) else (echo   [OK] %1 なし)
exit /b 0
