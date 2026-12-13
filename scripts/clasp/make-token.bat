@echo off
chcp 65001 >nul
rem  強い合言葉（48文字）を作って画面に出すだけ。ファイルには保存しません。
rem  画面の値をコピーして、Apps Script の「スクリプト プロパティ」に自分で貼り付けます（チャット・メールに貼らない）。
node -e "console.log(require(\"crypto\").randomBytes(24).toString(\"hex\"))"
echo.
echo 上の文字列をコピーしてください。この画面を閉じると消えます。
pause
