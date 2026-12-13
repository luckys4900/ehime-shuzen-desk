@echo off
rem ============================================================
rem  修正依頼キューを処理する（既定は「手動」：このファイルをダブルクリック）
rem  定時自動実行：無効（公式な確認待ち）。手でダブルクリックして使う（PC・Claude Code方式）。
rem ============================================================
chcp 65001 >nul
setlocal EnableExtensions
set "ENVBAT=%USERPROFILE%\ehime-lead\env.bat"
set "LEAD_DATA_DIR=%USERPROFILE%\ehime-lead\data"
set "LOGDIR=%USERPROFILE%\ehime-lead\data\logs"
if not exist "%LOGDIR%" mkdir "%LOGDIR%"
set "LOG=%LOGDIR%\queue-run.log"
if not exist "%ENVBAT%" goto :noenv
rem env.bat には GAS_ADMIN_URL と QUEUE_TOKEN だけを書く（リポジトリの外。APIキーは書かない）
call "%ENVBAT%"

rem --- 従量課金になりうる環境変数を、念のため明示的に消す（あれば警告）
if defined ANTHROPIC_API_KEY echo [警告] ANTHROPIC_API_KEY が設定されていました。この実行では無効にします。Windowsの環境変数から削除してください。
if defined ANTHROPIC_AUTH_TOKEN echo [警告] ANTHROPIC_AUTH_TOKEN が設定されていました。この実行では無効にします。
set ANTHROPIC_API_KEY=
set ANTHROPIC_AUTH_TOKEN=
set ANTHROPIC_BASE_URL=
set CLAUDE_CODE_USE_BEDROCK=
set CLAUDE_CODE_USE_VERTEX=
set CLAUDE_CODE_USE_FOUNDRY=
set AWS_BEARER_TOKEN_BEDROCK=
set CLAUDE_CODE_OAUTH_TOKEN=

set "PY=python"
where python >nul 2>&1 || set "PY=py -3"
pushd "%~dp0..\..\lead-engine" || goto :nopath
set "PYTHONPATH=%CD%"
set PYTHONUTF8=1

echo ==== %DATE% %TIME% queue-run 開始 ==== >> "%LOG%"
%PY% -m lead_engine queue preflight >> "%LOG%" 2>&1
set RC=%ERRORLEVEL%
if not "%RC%"=="0" goto :preflight_ng

%PY% -m lead_engine queue run >> "%LOG%" 2>&1
set RC=%ERRORLEVEL%
echo ==== %DATE% %TIME% queue-run 終了 コード=%RC% ==== >> "%LOG%"
if "%RC%"=="0" goto :ok
if "%RC%"=="75" goto :limit
if "%RC%"=="3" goto :already
goto :ng

:ok
echo 完了しました（または、他のClaude Code作業中のため後回しにしました）。結果は管理画面で確認してください。
set FINAL=0
goto :end

:limit
echo Claude Code の利用上限に達したため、途中で止めました。未完了の依頼は「未処理」に戻してあります。
echo 上限が回復したあとに、もう一度このファイルをダブルクリックしてください（続きを処理します）。
set FINAL=0
goto :end

:already
echo 別の queue-run が実行中です。何もしません。
set FINAL=0
goto :end

:preflight_ng
echo [NG] 事前チェックで止まりました（コード %RC%）。理由は次のログの末尾にあります。
echo      %LOG%
echo      queue-preflight.bat をダブルクリックすると詳しい理由が出ます。
set FINAL=%RC%
goto :end

:ng
echo [エラー] コード %RC%。ログを確認してください：%LOG%
echo       コード4＝結果の送信に失敗（控えに保存済み。次回の実行で自動再送します）
set FINAL=%RC%
goto :end

:noenv
echo [NG] %ENVBAT% がありません。docs\REVISION_QUEUE.md の手順3を見て作ってください。
set FINAL=2
goto :done

:nopath
echo [NG] lead-engine フォルダが見つかりません。
set FINAL=2
goto :done

:end
echo.
echo ログ：%LOG%
echo ※ Settings ^> Usage の「追加使用量（usage credits）」は必ずOFFのままにしてください。
popd
:done
pause
endlocal & exit /b %FINAL%
