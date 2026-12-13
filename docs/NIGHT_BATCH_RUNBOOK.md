# 夜間バッチ運用手順（lead-engine）

夜間に情報を集めて「承認待ちの候補」を作るまでが対象です。**メール・電話・フォームの自動送信は一切ありません。** 朝の使い方は `DAILY_SALES_WORKFLOW.md` を参照してください。

## 1. 手順の順番

`python -m lead_engine run-nightly` が、次の順に実行し、各ステップの結果を `LEAD_DATA_DIR/state/nightly-state.json` に記録します。

| # | ステップ | 内容 |
|---|---|---|
| 0 | capability_sync | 施工能力の台帳（スプレッドシートの `施工能力`）を `capability.json` に取り込む（未設定なら skipped）。台帳を変えるとゲートが変わる |
| 1 | check_defaults | changedetection.io のウォッチが台帳にあるものだけか確認（無いものがあれば失敗） |
| 2 | monitor_sync | 台帳の「可」＋確認日ありだけを監視に登録（robots が UNKNOWN の URL は登録しない） |
| 3 | monitor_pull | 前回以降の差分を候補にする（＋ `webhooks/*.json`） |
| 4 | discover | 種（seed）のページから候補を探す |
| 5 | manual_findings | `live-findings.csv` を候補にする |
| 6 | pipeline | 正規化 → 重複排除 → 分類 → 対応力 → ゲート → 優先度 → `queue-YYYYMMDD.csv` |
| 7 | propose | ゲート通過・承認済みの候補の営業文面案を作る。入力（原文・出典URL・ゲート・営業チャネル・LP・`templates.json` の版・対応力設定）が変わった候補は作り直す（古い案は `.prev`） |
| 8 | **push** | **最後に**、キューの行と今回の実行状況（run_id・開始/終了・ステップごとの状態・件数）をスプレッドシートの `lead_import` へ送る。CSV の貼り付けは要らない |

メニュー「リード候補の取込」への CSV 貼り付け（`python -m lead_engine export` の出力）は、**push が使えないときの手動の代替**です。

## 1.1 push（スプレッドシートへ送る）

環境変数（リポジトリの外に置く。**ファイルに書かない・コミットしない**）：

| 変数 | 内容 |
|---|---|
| `GAS_WEBAPP_URL` | Apps Script のウェブアプリの URL（`https://script.google.com/macros/s/…/exec`）。https 以外は拒否（試験用の 127.0.0.1 だけ例外） |
| `LEAD_IMPORT_TOKEN` | スクリプト プロパティ `LEAD_IMPORT_TOKEN` と同じ値。**32文字以上**（短いと双方で無効） |
| `LP_BASE_URL` | 営業文面に入れる本番の LP の URL（`utm_source=sales` などは自動で付く） |

- 送る内容：前回 push した後に**変わった行だけ**（`state/push-state.json`）。1回で最大400行／約25万字。残りは次の夜に送る。
- スプレッドシート側：既存の `item_id` は**更新**（期限・募集状況・ゲート・優先度・題名・原文・出典URL・取得日時）。人の判断は触らないが、営業に関わる条件が変わった候補の「承認」「電話」は「要再確認」に戻り、理由が残る。
- **同じ run_id は二度取り込まない**（再実行・再送しても安全）。
- 手動：`python -m lead_engine push`（直前の夜間処理の状態を送る）／`python -m lead_engine pull-capability`（施工能力だけ取得）。

### 失敗と 0件 は別

| 夜の結果 | push が送るもの | 営業画面の「夜間処理の実行状況」 |
|---|---|---|
| 成功・新しい行あり | 状態 ok・行 | 緑「N件」 |
| **成功・新しい行なし** | 状態 ok・行なし | **緑「0件」** |
| **上流のステップが1つでも失敗**（source_error／api_down／quota）、または成功した前段が1つも無く pipeline が skipped | **状態 failed・行なし**（行は一切送らない） | **赤「失敗」**（失敗したステップが赤） |
| push 自体が失敗（ネットワーク・トークン違い） | （届かない） | 最後の記録が古いまま。N日前の表示と、未確定事項に「夜間処理が記録されていない」が出る。終了コード 1 |

「0件」は「何も新しくなかった」、「失敗」は「取得できていない」です。失敗の夜を 0件 と読み違えないことが目的です。

## 2. 失敗の状態

各ステップの状態は `ok / source_error / api_down / quota / skipped` のどれかです。`run-nightly` は、失敗（source_error / api_down / quota）があれば終了コード 1 を返します。

| 状態 | 意味 | 対応 |
|---|---|---|
| ok | 正常 | なし |
| source_error | 情報源のエラー（HTTP エラー、台帳に無い監視 URL など） | `fetch-log.csv` と `manual-review.csv` を確認 |
| api_down | changedetection.io に接続できない | プロセスと `CD_BASE_URL` を確認。復旧後に再実行 |
| quota | API が 429（上限） | 時間を置いて再実行 |
| skipped | 対象が無い・前段が失敗した | 理由は state の `detail` |

**前段が失敗したとき、後段は「足りないデータから候補を作らない」**：pipeline は、成功した前段（monitor／webhook／discover／manual）の候補だけを処理し、成功した前段が1つも無ければ skipped（propose も skipped）になります。LLM の失敗は前段の失敗ではなく、ルールだけの判定に切り替わるだけです（`llm_status` に残る）。

再実行は安全です。同じ item_id はキューに二度入らず、再通知もされません。

## 3. 他の GPU ジョブとぶつからないために

- LLM のステップは `LLM_BASE_URL` が応答するときだけ動きます。応答しなければルールだけで続けます（`llm_status = unavailable`）。
- **ロックファイル（既存のエージェント管理が見るもの）**
  - `LEAD_DATA_DIR/locks/gpu-busy.lock`：**他のジョブが GPU を使っている間、他のジョブ側が作る**。これがあると lead-engine は LLM を使わない（`llm_status = skipped_gpu_busy`）。
  - `LEAD_DATA_DIR/locks/lead-engine-llm.lock`：lead-engine が LLM を使っている間だけ存在する。エージェント管理はこれがある間、重い GPU ジョブの起動を待つこと。
  - `LEAD_DATA_DIR/locks/nightly.lock`：二重起動の防止（同時に2つ走らない）。
- 夜間バッチは GPU の空いている時間帯（例：深夜 2〜4 時）に置いてください。

## 4. スケジュール

### Windows タスク スケジューラ

> **注意：この Windows 用の手順（BAT・タスク スケジューラの設定）は、この環境（Linux）では実行・検証していません。** 初回は人が画面の前で1回動かし、`nightly.log` と `state\nightly-state.json` を確認してから、スケジュールに入れてください。

**1. 秘密と設定は、リポジトリの外のファイルに置く**：`%USERPROFILE%\ehime-lead\env.bat`（このファイルは共有・コミットしない。置いたら、自分のアカウントだけが読めるように権限を絞る）

```bat
@echo off
set "LEAD_REPO=D:\ehime-shuzen-desk"
set "LEAD_DATA_DIR=D:\lead-data"
set "LEAD_CONTACT=you@example.com"
set "GAS_WEBAPP_URL=（ウェブアプリの URL）"
set "LEAD_IMPORT_TOKEN=（32文字以上。スクリプト プロパティと同じ値）"
set "LP_BASE_URL=（本番の LP の URL）"
set "CD_BASE_URL=http://127.0.0.1:5000"
set "CD_API_KEY=（changedetection.io の API キー）"
set "LLM_BASE_URL=http://127.0.0.1:11434/v1"
set "LLM_MODEL=（使うモデル名）"
```

**2. `run-nightly.bat`**（これもリポジトリの外。`%USERPROFILE%\ehime-lead\run-nightly.bat`）：

```bat
@echo off
setlocal
set "ENVBAT=%USERPROFILE%\ehime-lead\env.bat"
if not exist "%ENVBAT%" ( echo env.bat not found: %ENVBAT% & exit /b 2 )
call "%ENVBAT%"
if "%LEAD_DATA_DIR%"=="" ( echo LEAD_DATA_DIR is not set & exit /b 2 )
if not exist "%LEAD_DATA_DIR%\locks" mkdir "%LEAD_DATA_DIR%\locks"

rem GPU：ほかのジョブが使用中（gpu-busy.lock がある）なら、LLM を使わずルールだけで動かす。
rem LLM を使う間は、エンジンが locks\lead-engine-llm.lock を作る（エージェント管理はこれがある間、重いGPUジョブを待つ）
if exist "%LEAD_DATA_DIR%\locks\gpu-busy.lock" set "LLM_BASE_URL="

rem 二重起動の防止：ロックファイルのハンドルを握ったまま実行する（握れなければ実行しない）
set "RAN="
( call :run ) 9>"%LEAD_DATA_DIR%\locks\nightly-bat.lock"
if not defined RAN ( echo another run is in progress or the lock could not be taken >> "%LEAD_DATA_DIR%\nightly.log" & exit /b 3 )
exit /b %RUNCODE%

:run
set "RAN=1"
cd /d "%LEAD_REPO%\lead-engine"
echo ==== %DATE% %TIME% ==== >> "%LEAD_DATA_DIR%\nightly.log"
py -3 -m lead_engine run-nightly >> "%LEAD_DATA_DIR%\nightly.log" 2>&1
set "RUNCODE=%ERRORLEVEL%"
exit /b %RUNCODE%
```

- **何度実行しても安全**：同じ item_id は二度キューに入らず、push も変わった行だけ・同じ run_id は一度だけです。失敗した夜は、あとで手で再実行して構いません（朝までに終わっていれば、サイドバーが緑になります）。終了コードが 1 のときは、`nightly.log` と `state\nightly-state.json` の失敗したステップを見ます。
- 二重起動はエンジン側（`locks\nightly.lock`）でも防がれます。

**3. タスク スケジューラの設定**（画面で設定する場合は、次の項目を確認します）：

- トリガー：毎日 02:30（GPU の空いている時間帯）
- 操作：プログラム＝`%USERPROFILE%\ehime-lead\run-nightly.bat`
- 全般：「ユーザーがログオンしているかどうかにかかわらず実行する」、「最上位の特権で実行する」は**オフ**
- 条件：**「ネットワーク接続が使用可能な場合のみタスクを開始する」にチェック**（push と情報源の取得にネットワークが要る）／**「タスクを実行するためにスリープを解除する」にチェック**（夜間にスリープしている PC でも動かす。ノート PC は AC 電源の条件も確認）
- 設定：「スケジュールされた時刻にタスクを開始できなかった場合、すぐにタスクを開始する」にチェック／「タスクが既に実行中の場合」＝「新しいインスタンスを開始しない」／停止までの時間＝3時間

PowerShell で登録する場合の例（同じ設定）：

```powershell
$a = New-ScheduledTaskAction -Execute "$env:USERPROFILE\ehime-lead\run-nightly.bat"
$t = New-ScheduledTaskTrigger -Daily -At 2:30am
$s = New-ScheduledTaskSettingsSet -RunOnlyIfNetworkAvailable -WakeToRun -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 3)
Register-ScheduledTask -TaskName "EhimeLeadNightly" -Action $a -Trigger $t -Settings $s
```

`--single-view` はスケジュールに入れないでください（人が手で行うものです）。

### cron（Linux）

```cron
30 2 * * * cd /home/me/ehime-shuzen-desk/lead-engine && LEAD_DATA_DIR=/home/me/lead-data CD_BASE_URL=http://127.0.0.1:5000 CD_API_KEY=… python3 -m lead_engine run-nightly >> /home/me/lead-data/nightly.log 2>&1
```

API キー等は、cron の行に直接書かず、権限 600 の環境ファイルから読み込む方が安全です。

## 5. changedetection.io の既定ウォッチが無効か確認する

初期状態の changedetection.io には、サンプルのウォッチ（例：`news.ycombinator.com`、changedetection.io の更新履歴）が入っています。これらは**台帳に無い URL を取得する**ので、必ず確認します。

1. `python -m lead_engine monitor check-defaults`
   - 台帳に無い（または台帳で自動取得を許していない）ウォッチを一覧にし、あれば**終了コード 2 で失敗**します。
2. 削除する場合：`python -m lead_engine monitor check-defaults --delete`（対象を表示し、`DELETE` と入力したときだけ削除）。画面（`http://127.0.0.1:5000`）から手で削除しても構いません。
3. `run-nightly` も毎回この確認をし、失敗すると monitor_sync / monitor_pull を実行しません。
4. 画面での確認：ウォッチ一覧に、台帳の「可」の情報源以外が残っていないこと。

changedetection.io は 127.0.0.1 だけで待ち受けさせ（外部公開しない）、API キーは `.env` やバッチファイルなどリポジトリの外に置きます。changedetection.io 自体は robots.txt を確認しないので、**登録する URL は lead-engine の `monitor sync` が robots=OK を確認したものだけ**にします。

## 6. 朝に見るもの

- **スプレッドシートの「営業画面」サイドバー（運営メニュー → 営業画面を開く）の「夜間処理の実行状況」**：赤「失敗」／緑「0件」／緑「N件」。
- `python -m lead_engine status`：最後の実行と、キューの件数。
- `manual-review.csv`：人が見る情報源（自動では取得していません）。
- `source-proposals.csv`：新しく見つけた情報源の登録案。規約・robots・間隔・営業利用可否を人が確認するまで、監視には入りません。
