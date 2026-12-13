# 夜間バッチ運用手順（lead-engine）

夜間に情報を集めて「承認待ちの候補」を作るまでが対象です。**メール・電話・フォームの自動送信は一切ありません。** 朝の使い方は `DAILY_SALES_WORKFLOW.md` を参照してください。

## 1. 手順の順番

`python -m lead_engine run-nightly` が、次の順に実行し、各ステップの結果を `LEAD_DATA_DIR/state/nightly-state.json` に記録します。

| # | ステップ | 内容 |
|---|---|---|
| 1 | check_defaults | changedetection.io のウォッチが台帳にあるものだけか確認（無いものがあれば失敗） |
| 2 | monitor_sync | 台帳の「可」＋確認日ありだけを監視に登録（robots が UNKNOWN の URL は登録しない） |
| 3 | monitor_pull | 前回以降の差分を候補にする（＋ `webhooks/*.json`） |
| 4 | discover | 種（seed）のページから候補を探す |
| 5 | manual_findings | `live-findings.csv` を候補にする |
| 6 | pipeline | 正規化 → 重複排除 → 分類 → 対応力 → ゲート → 優先度 → `queue-YYYYMMDD.csv` |
| 7 | propose | ゲート通過・承認済みの候補の営業文面案を作る |

その後、人が `python -m lead_engine export` で作った CSV を、スプレッドシートの「リード候補の取込」へ貼ります（自動化しても構いませんが、データを返さない `lead_import` を使い、判断は必ず人が入れます）。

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

`run-nightly.bat`（リポジトリの外に置く）：

```bat
@echo off
set LEAD_DATA_DIR=D:\lead-data
set LEAD_CONTACT=you@example.com
set CD_BASE_URL=http://127.0.0.1:5000
set CD_API_KEY=（changedetection.io の API キー。このファイルは共有しない）
set LLM_BASE_URL=http://127.0.0.1:11434/v1
set LLM_MODEL=qwen（使うモデル名）
cd /d D:\ehime-shuzen-desk\lead-engine
py -3 -m lead_engine run-nightly >> D:\lead-data\nightly.log 2>&1
```

タスク スケジューラで「毎日 02:30」「ログオンしていなくても実行」「最上位の特権は不要」に設定します。`--single-view` はスケジュールに入れないでください（人が手で行うものです）。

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

- `python -m lead_engine status`：最後の実行と、キューの件数。
- `manual-review.csv`：人が見る情報源（自動では取得していません）。
- `source-proposals.csv`：新しく見つけた情報源の登録案。規約・robots・間隔・営業利用可否を人が確認するまで、監視には入りません。
